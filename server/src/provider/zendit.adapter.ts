import { Injectable, Logger } from '@nestjs/common';
import { ProviderAdapter, FulfillmentResult } from './provider.interface';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class ZenditAdapter implements ProviderAdapter {
  private readonly logger = new Logger(ZenditAdapter.name);

  constructor(private configService: ConfigService) {}

  async executeFulfillment(
    orderId: string,
    recipient: string,
    amountInr: number,
    itemType: 'GIFT_CARD' | 'ESIM_PLAN' | 'MOBILE_TOPUP',
  ): Promise<FulfillmentResult> {
    const apiKey = this.configService.get<string>('ZENDIT_API_KEY');
    const baseUrl =
      this.configService.get<string>('ZENDIT_BASE_URL') || 'https://api.zendit.io/v1';
    const allowMock =
      process.env.NODE_ENV !== 'production' &&
      this.configService.get<string>('ALLOW_PROVIDER_MOCK') === 'true';

    this.logger.log(
      `Zendit Dispatching: Order=${orderId}, Type=${itemType}, Amount=₹${amountInr}`,
    );

    if (!apiKey || apiKey.startsWith('replace_with_') || apiKey.includes('sample_key')) {
      if (allowMock) {
        this.logger.warn(`ALLOW_PROVIDER_MOCK=true: simulating Zendit fulfillment for Order=${orderId}`);
        return {
          success: true,
          voucherCode:
            itemType === 'ESIM_PLAN'
              ? `LPA:1$rsp.zendit.io$ESIM-DEV-${orderId.slice(0, 8).toUpperCase()}`
              : `TOPUP-DEV-${orderId.slice(0, 8).toUpperCase()}`,
          voucherPin: itemType === 'ESIM_PLAN' ? 'ActivationCode=123456' : 'N/A',
          providerReference: `ZEN-DEV-${Date.now()}`,
          isRetryable: false,
        };
      }
      return {
        success: false,
        providerReference: '',
        error: 'ZENDIT_API_KEY is not configured with a live credential',
        isRetryable: false,
      };
    }

    const endpoint =
      itemType === 'ESIM_PLAN'
        ? `${baseUrl}/esim/purchases`
        : `${baseUrl}/topups/purchases`;

    const payload =
      itemType === 'ESIM_PLAN'
        ? {
            offerId: this.configService.get<string>('ZENDIT_DEFAULT_ESIM_OFFER_ID') || 'ESIM_GLOBAL_1GB',
            transactionId: orderId,
            destination: recipient,
          }
        : {
            offerId: this.configService.get<string>('ZENDIT_DEFAULT_TOPUP_OFFER_ID') || 'TOPUP_IN_PREPAID',
            transactionId: orderId,
            recipientPhoneNumber: recipient,
            value: {
              amount: amountInr * 100,
              currency: 'INR',
            },
          };

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });

      const data: any = await response.json().catch(() => ({}));

      if (!response.ok) {
        const isRetryable = response.status === 429 || response.status >= 500;
        return {
          success: false,
          providerReference: String(data?.transactionId || ''),
          error: `Zendit API error (${response.status}): ${data?.message || response.statusText}`,
          isRetryable,
        };
      }

      return {
        success: true,
        voucherCode: String(
          data?.confirmation?.activationCode ||
            data?.confirmation?.lpa ||
            data?.voucherCode ||
            data?.transactionId ||
            orderId,
        ),
        voucherPin: data?.confirmation?.iccid || data?.pin || 'N/A',
        providerReference: String(data?.transactionId || `ZEN-${Date.now()}`),
        isRetryable: false,
      };
    } catch (error: any) {
      this.logger.error(`Zendit network error for Order=${orderId}: ${error.message}`);
      return {
        success: false,
        providerReference: '',
        error: `Zendit network failure: ${error.message}`,
        isRetryable: true,
      };
    }
  }

  async getBalance(): Promise<{ balance: number; currency: string }> {
    const apiKey = this.configService.get<string>('ZENDIT_API_KEY');
    const baseUrl =
      this.configService.get<string>('ZENDIT_BASE_URL') || 'https://api.zendit.io/v1';
    if (!apiKey || apiKey.startsWith('replace_with_')) {
      throw new Error('ZENDIT_API_KEY is not configured');
    }

    const response = await fetch(`${baseUrl}/balance`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15000),
    });

    const res: any = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(`Zendit balance error (${response.status}): ${res?.message || response.statusText}`);
    }

    const divisor =
      typeof res?.currencyDivisor === 'number' && res.currencyDivisor > 0
        ? res.currencyDivisor
        : 1;
    const rawAvailable =
      typeof res?.availableBalance === 'number'
        ? res.availableBalance
        : typeof res?.balance === 'number'
          ? res.balance
          : 0;
    const balance = rawAvailable / divisor;

    this.logger.log(
      JSON.stringify({
        event: 'rewards.balance_fetched',
        balance,
        currency: res?.currency || 'USD',
        provider: 'zendit',
      }),
    );

    return { balance, currency: res?.currency || 'USD' };
  }
}
