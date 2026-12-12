import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';
import { ProviderService } from './provider.service';
import { LedgerService } from '../ledger/ledger.service';
import { DbService } from '../db/db.service';
import * as schema from '../db/schema';
import { eq } from 'drizzle-orm';

export interface FulfillmentRetryJob {
  orderId: string;
  userId: string;
  provider: 'ZENDIT' | 'GIFTBIT';
  itemType: 'GIFT_CARD' | 'ESIM_PLAN' | 'MOBILE_TOPUP';
  recipient: string;
  amountInr: number;
  title: string;
  attempt: number;
  lastError?: string;
  nextRunAt: number;
}

@Injectable()
export class FulfillmentRetryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FulfillmentRetryService.name);
  private readonly RETRY_ZSET_KEY = 'rewards:fulfillment:retry_schedule';
  private readonly DLQ_LIST_KEY = 'rewards:fulfillment:dlq';
  private readonly MAX_ATTEMPTS = 5;
  private pollTimer: NodeJS.Timeout | null = null;
  private isProcessing = false;

  constructor(
    private readonly redisService: RedisService,
    private readonly providerService: ProviderService,
    private readonly ledgerService: LedgerService,
    private readonly dbService: DbService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    this.pollTimer = setInterval(() => {
      this.processDueJobs().catch((err) =>
        this.logger.error('Error polling fulfillment retry queue', err.stack),
      );
    }, 5000);
  }

  onModuleDestroy() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async enqueueRetry(
    job: Omit<FulfillmentRetryJob, 'attempt' | 'nextRunAt'>,
    errorMsg: string,
  ) {
    const client = this.redisService.getClient();
    if (!client || !client.isOpen) {
      this.logger.warn(
        `Redis unavailable; cannot enqueue fulfillment retry for order ${job.orderId}`,
      );
      return;
    }

    const nextJob: FulfillmentRetryJob = {
      ...job,
      attempt: 1,
      lastError: errorMsg,
      nextRunAt: Date.now() + this.computeBackoffMs(1),
    };

    await client.zAdd(this.RETRY_ZSET_KEY, [
      { score: nextJob.nextRunAt, value: JSON.stringify(nextJob) },
    ]);
    this.logger.warn(
      `Enqueued fulfillment retry #1 for order ${job.orderId} (${job.provider})`,
    );
  }

  private async processDueJobs() {
    if (this.isProcessing) return;
    const client = this.redisService.getClient();
    if (!client || !client.isOpen) return;

    this.isProcessing = true;
    try {
      const now = Date.now();
      const dueRawJobs = await client.zRangeByScore(this.RETRY_ZSET_KEY, 0, now, {
        LIMIT: { offset: 0, count: 10 },
      });

      for (const rawJob of dueRawJobs) {
        const claimed = await client.zRem(this.RETRY_ZSET_KEY, rawJob);
        if (!claimed) continue;

        const job: FulfillmentRetryJob = JSON.parse(rawJob);
        await this.executeJob(job);
      }
    } finally {
      this.isProcessing = false;
    }
  }

  private async executeJob(job: FulfillmentRetryJob) {
    try {
      this.logger.log(
        `Executing fulfillment retry attempt ${job.attempt}/${this.MAX_ATTEMPTS} for order ${job.orderId}`,
      );

      const dispatchResult = await this.providerService.fulfillOrder(
        job.orderId,
        job.recipient,
        job.amountInr,
        job.provider,
        job.itemType,
      );

      if (!dispatchResult.success) {
        throw new Error(dispatchResult.error || 'Provider fulfillment failed on retry');
      }

      await this.ledgerService.finalizeFundsForOrder(
        job.orderId,
        job.provider,
        job.amountInr,
        `Retry payout: ${job.title}`,
      );

      if (this.dbService.db) {
        await this.dbService.db
          .update(schema.gatewayOrders)
          .set({
            state: 'COMPLETED',
            retryCount: job.attempt,
            failureReason: null,
            updatedAt: new Date(),
          })
          .where(eq(schema.gatewayOrders.id, job.orderId));
      }

      this.logger.log(`Fulfillment retry succeeded for order ${job.orderId}`);
    } catch (error: any) {
      const nextAttempt = job.attempt + 1;
      const client = this.redisService.getClient();
      if (!client || !client.isOpen) return;

      if (nextAttempt > this.MAX_ATTEMPTS) {
        const dlqEntry = {
          ...job,
          failedAt: new Date().toISOString(),
          finalError: error.message,
        };
        await client.lPush(this.DLQ_LIST_KEY, JSON.stringify(dlqEntry));
        this.logger.error(
          `CRITICAL_DLQ_ALERT: Order ${job.orderId} moved to ${this.DLQ_LIST_KEY} after ${this.MAX_ATTEMPTS} failed attempts`,
        );
        return;
      }

      const rescheduled: FulfillmentRetryJob = {
        ...job,
        attempt: nextAttempt,
        lastError: error.message,
        nextRunAt: Date.now() + this.computeBackoffMs(nextAttempt),
      };
      await client.zAdd(this.RETRY_ZSET_KEY, [
        { score: rescheduled.nextRunAt, value: JSON.stringify(rescheduled) },
      ]);
      this.logger.warn(
        `Retry #${job.attempt} failed for order ${job.orderId}; rescheduled attempt #${nextAttempt}`,
      );
    }
  }

  private computeBackoffMs(attempt: number): number {
    const baseMs = 15_000 * Math.pow(2, attempt - 1);
    const jitterMs = Math.floor(Math.random() * 3000);
    return baseMs + jitterMs;
  }
}
