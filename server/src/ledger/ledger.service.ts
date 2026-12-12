import {
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
  InternalServerErrorException,
} from '@nestjs/common';
import { DbService } from '../db/db.service';
import * as schema from '../db/schema';
import { eq, sql } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';

export interface LedgerEntryDto {
  accountCode: string;
  amountCents: bigint;
  direction: 'DEBIT' | 'CREDIT';
  currency?: string;
}

@Injectable()
export class LedgerService {
  private readonly logger = new Logger(LedgerService.name);
  private readonly memoryIdempotencyLocks = new Set<string>();

  constructor(private dbService: DbService) {}

  /**
   * Executes a robust atomic Double-Entry transaction on PostgreSQL with pessimistic row locking
   */
  async postTransaction(
    referenceType: string,
    referenceId: string,
    description: string,
    entries: LedgerEntryDto[],
    correlationId: string = uuidv4(),
    idempotencyKey?: string,
  ): Promise<string> {
    const debits = entries
      .filter((e) => e.direction === 'DEBIT')
      .reduce((acc, e) => acc + e.amountCents, 0n);
    const credits = entries
      .filter((e) => e.direction === 'CREDIT')
      .reduce((acc, e) => acc + e.amountCents, 0n);

    if (debits !== credits || debits === 0n) {
      throw new BadRequestException(
        `Unbalanced Transaction! Debits (${debits}) must equal Credits (${credits}) and exceed zero.`,
      );
    }

    if (!this.dbService.db) {
      if (process.env.NODE_ENV === 'production') {
        throw new InternalServerErrorException('PostgreSQL database is unavailable in production');
      }
      this.logger.warn(`Database not initialized. Posting simulated transaction: ${description}`);
      return `SIM-TX-${uuidv4().substring(0, 8)}`;
    }

    try {
      return await this.dbService.db.transaction(async (tx) => {
        if (idempotencyKey) {
          const [existingJournal] = await tx
            .select()
            .from(schema.journalEntries)
            .where(eq(schema.journalEntries.idempotencyKey, idempotencyKey));

          if (existingJournal) {
            return existingJournal.id;
          }
        }

        // Step 1: Write Journal Entry Header
        const [journal] = await tx
          .insert(schema.journalEntries)
          .values({
            correlationId,
            idempotencyKey: idempotencyKey ?? null,
            referenceType,
            referenceId,
            description,
            metadata: {},
          })
          .returning();

        // Step 2: Handle entries sequentially to maintain strict ordering & lock records
        for (const entry of entries) {
          if (entry.amountCents <= 0n) {
            throw new BadRequestException('Ledger entry amount must be greater than zero.');
          }

          // Pessimistic Locking: Select account FOR UPDATE to serialize parallel balance modifications
          const [account] = await tx
            .select()
            .from(schema.accounts)
            .where(eq(schema.accounts.code, entry.accountCode))
            .for('update');

          if (!account) {
            throw new BadRequestException(
              `Chart of Account code ${entry.accountCode} does not exist.`,
            );
          }

          let balanceDelta = 0n;
          if (account.type === 'ASSET') {
            balanceDelta = entry.direction === 'DEBIT' ? entry.amountCents : -entry.amountCents;
          } else if (account.type === 'LIABILITY') {
            balanceDelta = entry.direction === 'CREDIT' ? entry.amountCents : -entry.amountCents;
          } else if (account.type === 'REVENUE') {
            balanceDelta = entry.direction === 'CREDIT' ? entry.amountCents : -entry.amountCents;
          } else if (account.type === 'EXPENSE') {
            balanceDelta = entry.direction === 'DEBIT' ? entry.amountCents : -entry.amountCents;
          }

          // Prevent negative balances on isolated user wallet liability accounts
          if (
            account.code.startsWith('LIABILITY:USER_WALLET:') &&
            account.balanceCents !== undefined &&
            account.balanceCents + balanceDelta < 0n
          ) {
            throw new BadRequestException(
              `Insufficient wallet balance in ${account.code}.`,
            );
          }

          // Step 3: Insert Line Item Entry
          await tx.insert(schema.ledgerEntries).values({
            journalId: journal.id,
            accountId: account.id,
            amountCents: entry.amountCents,
            direction: entry.direction,
            currency: entry.currency || 'INR',
          });

          // Step 4: Update Account Balance with Delta
          await tx
            .update(schema.accounts)
            .set({
              balanceCents: sql`${schema.accounts.balanceCents} + ${balanceDelta}`,
              updatedAt: new Date(),
            })
            .where(eq(schema.accounts.code, entry.accountCode));
        }

        this.logger.log(`Posted Journal ${journal.id} (${description}) Successfully.`);
        return journal.id;
      });
    } catch (error: any) {
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      this.logger.error(`Failed to post double entry transaction: ${error.message}`);
      throw new InternalServerErrorException(`Double entry journal failed: ${error.message}`);
    }
  }

  /**
   * Lookup an existing idempotent transaction result by idempotency key.
   */
  async findTransactionByIdempotencyKey(idempotencyKey: string): Promise<any | null> {
    if (!this.dbService.db) return null;

    const existingLock = await this.dbService.db.query.idempotencyLocks.findFirst({
      where: (fields, { eq }) => eq(fields.key, idempotencyKey),
    });
    if (existingLock?.responsePayload) {
      return existingLock.responsePayload;
    }

    const existingJournal = await this.dbService.db.query.journalEntries.findFirst({
      where: (fields, { eq }) => eq(fields.idempotencyKey, idempotencyKey),
    });
    if (existingJournal) {
      return {
        transactionId: existingJournal.id,
        status: 'COMPLETED',
      };
    }

    return null;
  }

  /**
   * Helper to ensure a thread-safe user wallet account exists in the Chart of Accounts
   */
  async getOrCreateUserWallet(userId: string): Promise<string> {
    const accountCode = `LIABILITY:USER_WALLET:${userId}`;
    if (!this.dbService.db) return accountCode;

    try {
      await this.dbService.db.transaction(async (tx) => {
        const [account] = await tx
          .select()
          .from(schema.accounts)
          .where(eq(schema.accounts.code, accountCode))
          .for('update');

        if (!account) {
          await tx.insert(schema.accounts).values({
            code: accountCode,
            name: `Isolated Wallet for User ${userId}`,
            type: 'LIABILITY',
            currency: 'INR',
            balanceCents: 0n,
            isActive: true,
          });
          this.logger.log(`Created isolated user liability wallet for: ${userId}`);
        }
      });
    } catch (error: any) {
      this.logger.warn(
        `Bypassed concurrent creation for user wallet (already created): ${error.message}`,
      );
    }

    return accountCode;
  }

  /**
   * Atomic Google Pay / Fiserv wallet top-up with idempotency persistence and balance return
   */
  async recordTopUp(params: {
    userId: string;
    amountCents: number;
    currency: string;
    externalReference: string;
    idempotencyKey: string;
  }): Promise<{ transactionId: string; newBalanceCents: number; status: string }> {
    const userWalletCode = await this.getOrCreateUserWallet(params.userId);
    const amountBigInt = BigInt(params.amountCents);
    if (amountBigInt <= 0n) {
      throw new BadRequestException('Top-up amount must exceed zero');
    }

    const existing = await this.findTransactionByIdempotencyKey(params.idempotencyKey);
    if (existing) {
      return existing;
    }

    const entries: LedgerEntryDto[] = [
      {
        accountCode: 'ASSET:CASH_FLOAT_INR',
        amountCents: amountBigInt,
        direction: 'DEBIT',
        currency: params.currency || 'INR',
      },
      {
        accountCode: userWalletCode,
        amountCents: amountBigInt,
        direction: 'CREDIT',
        currency: params.currency || 'INR',
      },
    ];

    const journalId = await this.postTransaction(
      'WALLET_TOPUP',
      params.externalReference,
      `Google Pay / Fiserv Top-Up for ${params.userId} (${params.externalReference})`,
      entries,
      uuidv4(),
      params.idempotencyKey,
    );

    const newBalanceInr = await this.getAccountBalance(userWalletCode);
    const result = {
      transactionId: journalId,
      newBalanceCents: Math.round(newBalanceInr * 100),
      status: 'COMPLETED',
    };

    if (this.dbService.db) {
      try {
        await this.dbService.db
          .insert(schema.idempotencyLocks)
          .values({
            key: params.idempotencyKey,
            userId: params.userId,
            lockedUntil: new Date(Date.now() + 86_400_000),
            responsePayload: result,
          })
          .onConflictDoNothing();
      } catch (e: any) {
        this.logger.warn(`Failed to cache top-up idempotency payload: ${e.message}`);
      }
    }

    return result;
  }

  /**
   * Compensating refund used by Admin DLQ recovery when a provider permanently fails fulfillment
   */
  async recordCompensatingRefund(params: {
    userId: string;
    amountCents: number;
    orderId: string;
    idempotencyKey: string;
  }): Promise<{ transactionId: string; newBalanceCents: number; status: string }> {
    const userWalletCode = await this.getOrCreateUserWallet(params.userId);
    const amountBigInt = BigInt(params.amountCents);
    if (amountBigInt <= 0n) {
      throw new BadRequestException('Refund amount must exceed zero');
    }

    const entries: LedgerEntryDto[] = [
      { accountCode: 'LIABILITY:PENDING_DISPATCH', amountCents: amountBigInt, direction: 'DEBIT' },
      { accountCode: userWalletCode, amountCents: amountBigInt, direction: 'CREDIT' },
    ];

    const journalId = await this.postTransaction(
      'GATEWAY_REFUND',
      params.orderId,
      `Admin DLQ Compensating Refund for Order ${params.orderId}`,
      entries,
      uuidv4(),
      params.idempotencyKey,
    );

    const newBalanceInr = await this.getAccountBalance(userWalletCode);
    return {
      transactionId: journalId,
      newBalanceCents: Math.round(newBalanceInr * 100),
      status: 'REFUNDED',
    };
  }

  /**
   * Step 1 of FIN-04: Reserve funds in Escrow (PENDING state) before hitting the remote provider API
   */
  async reserveFundsForOrder(
    orderId: string,
    userId: string,
    amountInr: number,
    description: string,
  ): Promise<string> {
    const userWalletCode = await this.getOrCreateUserWallet(userId);
    const amountCents = BigInt(amountInr) * 100n;

    const entries: LedgerEntryDto[] = [
      { accountCode: userWalletCode, amountCents, direction: 'DEBIT' },
      { accountCode: 'LIABILITY:PENDING_DISPATCH', amountCents, direction: 'CREDIT' },
    ];

    return await this.postTransaction(
      'ORDER_RESERVATION',
      orderId,
      `Reservation: ${description}`,
      entries,
    );
  }

  /**
   * Step 2 of FIN-04: Move reserved escrow funds to provider float once fulfillment succeeds (COMPLETED state)
   */
  async finalizeFundsForOrder(
    orderId: string,
    provider: 'ZENDIT' | 'GIFTBIT',
    amountInr: number,
    description: string,
  ): Promise<string> {
    const providerAccount =
      provider === 'GIFTBIT' ? 'ASSET:GIFTBIT_PREPAID_INR' : 'ASSET:ZENDIT_PREPAID_INR';
    const amountCents = BigInt(amountInr) * 100n;

    const entries: LedgerEntryDto[] = [
      { accountCode: 'LIABILITY:PENDING_DISPATCH', amountCents, direction: 'DEBIT' },
      { accountCode: providerAccount, amountCents, direction: 'CREDIT' },
    ];

    const result = await this.postTransaction(
      'Fulfillment_FINALIZATION',
      orderId,
      `Finalization: ${description} via ${provider}`,
      entries,
    );

    this.checkAndTriggerAutoReplenish(provider).catch((e) =>
      this.logger.error(`Background auto replenishment sweep failed: ${e.message}`),
    );

    return result;
  }

  /**
   * Step 3 of FIN-04: Release escrow reservation back to user wallet upon terminal failure (FAILED_TERMINAL / REFUNDED state)
   */
  async releaseReservationForOrder(
    orderId: string,
    userId: string,
    amountInr: number,
    description: string,
  ): Promise<string> {
    const userWalletCode = await this.getOrCreateUserWallet(userId);
    const amountCents = BigInt(amountInr) * 100n;

    const entries: LedgerEntryDto[] = [
      { accountCode: 'LIABILITY:PENDING_DISPATCH', amountCents, direction: 'DEBIT' },
      { accountCode: userWalletCode, amountCents, direction: 'CREDIT' },
    ];

    return await this.postTransaction(
      'RESERVATION_RELEASE',
      orderId,
      `Reversal/Refund: ${description}`,
      entries,
    );
  }

  /**
   * Safe Order Purchase: Debits User Wallet liability, Credits downstream provider float asset (Direct)
   */
  async recordOrderPurchase(
    orderId: string,
    amountInr: number,
    provider: 'ZENDIT' | 'GIFTBIT',
    itemTitle: string,
    idempotencyKey: string,
  ): Promise<boolean> {
    const memoryKey = `order:${idempotencyKey}`;

    if (this.memoryIdempotencyLocks.has(memoryKey)) {
      this.logger.warn(`Idempotent block triggered for key: ${idempotencyKey}`);
      return false;
    }
    this.memoryIdempotencyLocks.add(memoryKey);

    try {
      const amountCents = BigInt(amountInr) * 100n;
      const providerAccount =
        provider === 'GIFTBIT' ? 'ASSET:GIFTBIT_PREPAID_INR' : 'ASSET:ZENDIT_PREPAID_INR';

      const entries: LedgerEntryDto[] = [
        { accountCode: 'LIABILITY:USER_WALLETS', amountCents, direction: 'DEBIT' },
        { accountCode: providerAccount, amountCents, direction: 'CREDIT' },
      ];

      await this.postTransaction(
        'PURCHASE_ORDER',
        orderId,
        `Fulfillment: ${itemTitle} via ${provider}`,
        entries,
        uuidv4(),
        idempotencyKey,
      );

      this.checkAndTriggerAutoReplenish(provider).catch((e) =>
        this.logger.error(`Bg auto replenishment sweep failed: ${e.message}`),
      );

      return true;
    } finally {
      this.memoryIdempotencyLocks.delete(memoryKey);
    }
  }

  /**
   * Wallet Top Up: Debits System Operating Cash, Credits User Wallet Balance (Isolated)
   */
  async recordWalletTopup(userId: string, amountInr: number): Promise<string> {
    const userWalletCode = await this.getOrCreateUserWallet(userId);
    const amountCents = BigInt(amountInr) * 100n;
    const entries: LedgerEntryDto[] = [
      { accountCode: 'ASSET:CASH_FLOAT_INR', amountCents, direction: 'DEBIT' },
      { accountCode: userWalletCode, amountCents, direction: 'CREDIT' },
    ];

    return await this.postTransaction(
      'WALLET_TOPUP',
      userId,
      `User ${userId} Top-Up ₹${amountInr}`,
      entries,
    );
  }

  /**
   * Order Refund: Debits Downstream Provider Float Asset, Credits User Wallet Balance (Isolated)
   */
  async recordOrderRefund(
    orderId: string,
    userId: string,
    amountInr: number,
    provider: 'ZENDIT' | 'GIFTBIT',
  ): Promise<string> {
    const userWalletCode = await this.getOrCreateUserWallet(userId);
    const amountCents = BigInt(amountInr) * 100n;
    const providerAccount =
      provider === 'GIFTBIT' ? 'ASSET:GIFTBIT_PREPAID_INR' : 'ASSET:ZENDIT_PREPAID_INR';

    const entries: LedgerEntryDto[] = [
      { accountCode: providerAccount, amountCents, direction: 'DEBIT' },
      { accountCode: userWalletCode, amountCents, direction: 'CREDIT' },
    ];

    return await this.postTransaction(
      'GATEWAY_REFUND',
      orderId,
      `Refund for Order ${orderId} (${provider})`,
      entries,
    );
  }

  /**
   * Auto-Replenishment Threshold Sweep
   */
  async checkAndTriggerAutoReplenish(provider: 'ZENDIT' | 'GIFTBIT'): Promise<boolean> {
    if (!this.dbService.db) return false;

    const providerAccount =
      provider === 'GIFTBIT' ? 'ASSET:GIFTBIT_PREPAID_INR' : 'ASSET:ZENDIT_PREPAID_INR';

    const dateBucket = new Date().toISOString().substring(0, 13);
    const sweepLockKey = `SWEEP_LOCK:${provider}:${dateBucket}`;

    try {
      await this.dbService.db.insert(schema.idempotencyLocks).values({
        key: sweepLockKey,
        userId: 'SYSTEM_AUTOSWEEP',
        lockedUntil: new Date(Date.now() + 3600000),
      });
    } catch (e) {
      return false;
    }

    try {
      const account = await this.dbService.db.query.accounts.findFirst({
        where: (fields, { eq }) => eq(fields.code, providerAccount),
      });

      if (!account) return false;

      const thresholdCents = 1000000n;
      const replenishChunkCents = 5000000n;

      if (account.balanceCents < thresholdCents) {
        this.logger.warn(
          `Provider Float for ${provider} under limit (${account.balanceCents} cents). Triggering auto-replenish sweep...`,
        );

        const entries: LedgerEntryDto[] = [
          { accountCode: 'ASSET:CASH_FLOAT_INR', amountCents: replenishChunkCents, direction: 'DEBIT' },
          { accountCode: providerAccount, amountCents: replenishChunkCents, direction: 'CREDIT' },
        ];

        await this.postTransaction(
          'AUTO_REPLENISH',
          provider,
          `Auto Float Sweep: Top up ${providerAccount} from cash reserve`,
          entries,
        );

        return true;
      }
    } catch (err: any) {
      this.logger.error(`Failed to execute auto-replenish sweep: ${err.message}`);
    }

    return false;
  }

  /**
   * Get balance of a specific ledger account
   */
  async getAccountBalance(code: string): Promise<number> {
    if (!this.dbService.db) return 0;
    const account = await this.dbService.db.query.accounts.findFirst({
      where: (fields, { eq }) => eq(fields.code, code),
    });
    return account ? Number(account.balanceCents) / 100 : 0;
  }

  /**
   * Get balance for an isolated user wallet liability account
   */
  async getUserWalletBalance(userId: string): Promise<number> {
    const userWalletCode = await this.getOrCreateUserWallet(userId);
    return await this.getAccountBalance(userWalletCode);
  }
}
