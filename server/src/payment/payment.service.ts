import {
  Injectable,
  BadRequestException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { LedgerService } from '../ledger/ledger.service';
import * as crypto from 'crypto';

export interface ChargeGooglePayDto {
  userId: string;
  amountCents: number;
  currency: string;
  googlePayToken: string;
  idempotencyKey: string;
}

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);

  constructor(private readonly ledgerService: LedgerService) {}

  async processGooglePayTopUp(dto: ChargeGooglePayDto) {
    if (dto.amountCents <= 0) {
      throw new BadRequestException('Amount must be greater than zero');
    }

    // 1. Idempotency check before hitting payment processor
    const existingTx = await this.ledgerService.findTransactionByIdempotencyKey(
      dto.idempotencyKey,
    );
    if (existingTx) {
      this.logger.log(`Idempotent replay detected for key: ${dto.idempotencyKey}`);
      return existingTx;
    }

    // 2. Call Fiserv / First Data REST API server-side
    const fiservTxId = await this.chargeFiservGateway(dto);

    // 3. Atomically post double-entry ledger credit (Debit: Cash Float, Credit: User Wallet)
    try {
      return await this.ledgerService.recordTopUp({
        userId: dto.userId,
        amountCents: dto.amountCents,
        currency: dto.currency,
        externalReference: fiservTxId,
        idempotencyKey: dto.idempotencyKey,
      });
    } catch (error: any) {
      this.logger.error(
        `CRITICAL_RECONCILIATION_NEEDED: Fiserv charge ${fiservTxId} succeeded but ledger failed for user ${dto.userId}: ${error.message}`,
        error.stack,
      );
      throw new InternalServerErrorException(
        'Payment captured; balance reconciliation queued.',
      );
    }
  }

  private async chargeFiservGateway(dto: ChargeGooglePayDto): Promise<string> {
    const apiKey = process.env.FISERV_API_KEY;
    const apiSecret = process.env.FISERV_API_SECRET;
    const baseUrl = process.env.FISERV_BASE_URL || 'https://firstdata.com';

    if (!apiKey || !apiSecret) {
      throw new InternalServerErrorException(
        'Payment processor credentials are not configured on server',
      );
    }

    let parsedToken: Record<string, any>;
    try {
      parsedToken = JSON.parse(dto.googlePayToken);
    } catch {
      throw new BadRequestException('Malformed Google Pay token JSON payload');
    }

    const clientRequestId = dto.idempotencyKey;
    const timestamp = Date.now().toString();

    const payload = JSON.stringify({
      requestType: 'PaymentCardSaleTransaction',
      transactionAmount: {
        total: (dto.amountCents / 100).toFixed(2),
        currency: dto.currency,
      },
      paymentMethod: {
        walletType: 'GooglePay',
        encryptedPayment: parsedToken,
      },
    });

    const rawSignature = apiKey + clientRequestId + timestamp + payload;
    const hmac = crypto
      .createHmac('sha256', apiSecret)
      .update(rawSignature)
      .digest('base64');

    const response = await fetch(`${baseUrl}/payments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Api-Key': apiKey,
        'Client-Request-Id': clientRequestId,
        Timestamp: timestamp,
        'Message-Signature': hmac,
      },
      body: payload,
    });

    const data: any = await response.json().catch(() => ({}));
    const status = String(data?.transactionStatus || data?.transaction_status || '').toUpperCase();

    if (!response.ok || status !== 'APPROVED') {
      this.logger.warn(`Fiserv charge declined/failed with HTTP ${response.status}`);
      throw new BadRequestException(
        data?.error?.message || 'Payment declined by processor',
      );
    }

    return String(data.ipgTransactionId || data.transaction_id || clientRequestId);
  }
}
