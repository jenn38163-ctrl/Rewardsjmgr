import {
  Controller,
  Get,
  Post,
  Param,
  UseGuards,
  NotFoundException,
  BadRequestException,
  ServiceUnavailableException,
  Logger,
} from '@nestjs/common';
import { AuthGuard } from '../auth/auth.guard';
import { AdminGuard } from '../auth/admin.guard';
import { RedisService } from '../redis/redis.service';
import {
  FulfillmentRetryService,
  FulfillmentRetryJob,
} from '../provider/fulfillment-retry.service';
import { LedgerService } from '../ledger/ledger.service';

@Controller('admin/dlq')
@UseGuards(AuthGuard, AdminGuard)
export class AdminDlqController {
  private readonly logger = new Logger(AdminDlqController.name);
  private readonly DLQ_LIST_KEY = 'rewards:fulfillment:dlq';

  constructor(
    private readonly redisService: RedisService,
    private readonly retryService: FulfillmentRetryService,
    private readonly ledgerService: LedgerService,
  ) {}

  @Get()
  async listDeadLetterJobs() {
    const client = this.redisService.getClient();
    if (!client || !client.isOpen) {
      throw new ServiceUnavailableException('Redis is currently unavailable');
    }
    const rawItems = await client.lRange(this.DLQ_LIST_KEY, 0, 99);
    const items = rawItems.map((raw) => JSON.parse(raw));
    return {
      count: items.length,
      items,
    };
  }

  @Post(':orderId/replay')
  async replayDeadLetterJob(@Param('orderId') orderId: string) {
    const removedJob = await this.removeJobFromDlq(orderId);
    if (!removedJob) {
      throw new NotFoundException(`Order ${orderId} not found in DLQ`);
    }

    await this.retryService.enqueueRetry(
      {
        orderId: removedJob.orderId,
        userId: removedJob.userId,
        provider: removedJob.provider,
        itemType: removedJob.itemType,
        recipient: removedJob.recipient,
        amountInr: removedJob.amountInr,
        title: removedJob.title,
      },
      'Manual admin DLQ replay',
    );

    this.logger.log(`Admin re-queued DLQ order ${orderId}`);
    return { status: 'REQUEUED', orderId };
  }

  @Post(':orderId/refund')
  async refundDeadLetterJob(@Param('orderId') orderId: string) {
    const removedJob = await this.removeJobFromDlq(orderId);
    if (!removedJob) {
      throw new NotFoundException(`Order ${orderId} not found in DLQ`);
    }

    try {
      const refundResult = await this.ledgerService.recordCompensatingRefund({
        userId: removedJob.userId,
        amountCents: removedJob.amountInr * 100,
        orderId: removedJob.orderId,
        idempotencyKey: `dlq-refund-${removedJob.orderId}`,
      });
      this.logger.log(
        `Admin refunded DLQ order ${orderId} for user ${removedJob.userId}`,
      );
      return { status: 'REFUNDED', orderId, refundResult };
    } catch (error: any) {
      const client = this.redisService.getClient();
      if (client && client.isOpen) {
        await client.lPush(this.DLQ_LIST_KEY, JSON.stringify(removedJob));
      }
      throw new BadRequestException(
        `Refund failed; item restored to DLQ: ${error.message}`,
      );
    }
  }

  private async removeJobFromDlq(
    orderId: string,
  ): Promise<FulfillmentRetryJob | null> {
    const client = this.redisService.getClient();
    if (!client || !client.isOpen) {
      throw new ServiceUnavailableException('Redis is currently unavailable');
    }
    const rawItems = await client.lRange(this.DLQ_LIST_KEY, 0, -1);
    for (const raw of rawItems) {
      const parsed: FulfillmentRetryJob = JSON.parse(raw);
      if (parsed.orderId === orderId) {
        const removedCount = await client.lRem(this.DLQ_LIST_KEY, 1, raw);
        return removedCount > 0 ? parsed : null;
      }
    }
    return null;
  }
}
