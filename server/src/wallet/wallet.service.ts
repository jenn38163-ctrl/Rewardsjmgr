import { Injectable, Logger, ServiceUnavailableException, BadRequestException } from '@nestjs/common';
import { LedgerService } from '../ledger/ledger.service';
import { DbService } from '../db/db.service';
import { RedisService } from '../redis/redis.service';
import * as crypto from 'crypto';

@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);

  constructor(
    private readonly ledgerService: LedgerService,
    private readonly dbService: DbService,
    private readonly redisService: RedisService,
  ) {}

  async registerDevicePushToken(
    userId: string,
    token: string,
    platform: string = 'ANDROID',
  ): Promise<{ registered: boolean }> {
    const trimmed = typeof token === 'string' ? token.trim() : '';
    if (!trimmed || trimmed.length > 512) {
      throw new BadRequestException('Invalid push notification token');
    }

    const client = this.redisService.getClient();
    if (client && client.isOpen) {
      const key = `fcm:tokens:${userId}`;
      await client.sAdd(key, trimmed);
      await client.expire(key, 60 * 60 * 24 * 90);
      await this.redisService.set(
        `fcm:meta:${crypto.createHash('sha256').update(trimmed).digest('hex')}`,
        JSON.stringify({ userId, platform, updatedAt: new Date().toISOString() }),
        60 * 60 * 24 * 90,
      );
    }

    this.logger.log(`Registered ${platform} push token for User=${userId}`);
    return { registered: true };
  }

  async getBalance(userId: string): Promise<{ balanceInr: number }> {
    const balance = await this.ledgerService.getUserWalletBalance(userId);
    return { balanceInr: balance };
  }

  async topUp(userId: string, amountInr: number): Promise<any> {
    this.logger.log(`Processing admin topup of ₹${amountInr} for User=${userId}`);
    const journalId = await this.ledgerService.recordWalletTopup(userId, amountInr);
    const newBalance = await this.getBalance(userId);
    return {
      success: true,
      journalId,
      newBalance: newBalance.balanceInr,
    };
  }

  /**
   * Generates a signed RS256 Google Wallet Loyalty Pass JWT so Android can save a pass via PayClient.savePasses()
   */
  async createLoyaltyPassJwt(
    userId: string,
    userEmail?: string,
  ): Promise<{ jwt: string; saveUrl: string }> {
    const issuerId = process.env.GOOGLE_WALLET_ISSUER_ID;
    const classId = process.env.GOOGLE_WALLET_CLASS_ID || 'rewards_membership_v1';
    const saEmail = process.env.GOOGLE_WALLET_SA_EMAIL;
    const privateKeyRaw = process.env.GOOGLE_WALLET_PRIVATE_KEY;

    if (!issuerId || !saEmail || !privateKeyRaw) {
      throw new ServiceUnavailableException(
        'Google Wallet Issuer credentials (GOOGLE_WALLET_ISSUER_ID, GOOGLE_WALLET_SA_EMAIL, GOOGLE_WALLET_PRIVATE_KEY) are not configured',
      );
    }

    const privateKey = privateKeyRaw.replace(/\\n/g, '\n');
    const objectId = `${issuerId}.${userId.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const fullClassId = `${issuerId}.${classId}`;

    const claims = {
      iss: saEmail,
      aud: 'google',
      origins: [],
      typ: 'savetowallet',
      iat: Math.floor(Date.now() / 1000),
      payload: {
        loyaltyObjects: [
          {
            id: objectId,
            classId: fullClassId,
            state: 'ACTIVE',
            accountId: userId,
            accountName: userEmail || 'Rewards Gateway Member',
            loyaltyPoints: {
              label: 'Status',
              balance: { string: 'Verified Member' },
            },
          },
        ],
      },
    };

    const headerB64 = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString(
      'base64url',
    );
    const payloadB64 = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const signingInput = `${headerB64}.${payloadB64}`;

    const signature = crypto
      .createSign('RSA-SHA256')
      .update(signingInput)
      .sign(privateKey, 'base64url');

    const jwt = `${signingInput}.${signature}`;
    return {
      jwt,
      saveUrl: `https://pay.google.com/gp/v/save/${jwt}`,
    };
  }

  async getAuditTrail(): Promise<any[]> {
    if (!this.dbService.db) return [];

    const journals = await this.dbService.db.query.journalEntries.findMany({
      orderBy: (fields, { desc }) => [desc(fields.postedAt)],
    });

    const enrichedJournals = await Promise.all(
      journals.map(async (j) => {
        const lines = await this.dbService.db.query.ledgerEntries.findMany({
          where: (fields, { eq }) => eq(fields.journalId, j.id),
        });

        const enrichedLines = await Promise.all(
          lines.map(async (line) => {
            const acc = await this.dbService.db.query.accounts.findFirst({
              where: (fields, { eq }) => eq(fields.id, line.accountId),
            });
            return {
              id: line.id,
              accountCode: acc ? acc.code : 'UNKNOWN',
              accountName: acc ? acc.name : 'Unknown Account',
              amountCents: Number(line.amountCents),
              direction: line.direction,
              currency: line.currency,
            };
          }),
        );

        return {
          id: j.id,
          correlationId: j.correlationId,
          referenceType: j.referenceType,
          referenceId: j.referenceId,
          description: j.description,
          postedAt: j.postedAt,
          entries: enrichedLines,
        };
      }),
    );

    return enrichedJournals;
  }

  async getChartOfAccounts(): Promise<any[]> {
    if (!this.dbService.db) return [];
    const accounts = await this.dbService.db.query.accounts.findMany();
    return accounts.map((a) => ({
      code: a.code,
      name: a.name,
      type: a.type,
      currency: a.currency,
      balanceInr: Number(a.balanceCents) / 100,
    }));
  }
}
