import { Injectable, Logger } from '@nestjs/common';
import { ProviderAdapter, FulfillmentResult } from './provider.interface';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class GiftbitAdapter implements ProviderAdapter {
  private readonly logger = new Logger(GiftbitAdapter.name);

  constructor(private configService: ConfigService) {}

  async executeFulfillment(
    orderId: string,
    recipient: string,
    amountInr: number,
    _itemType: 'GIFT_CARD' | 'ESIM_PLAN' | 'MOBILE_TOPUP',
  ): Promise<FulfillmentResult> {
    const apiKey = this.configService.get<string>('GIFTBIT_API_KEY');
    const baseUrl =
      this.configService.get<string>('GIFTBIT_BASE_URL') ||
      'https://api.giftbit.com/papi/v1';
    const allowMock =
      process.env.NODE_ENV !== 'production' &&
      this.configService.get<string>('ALLOW_PROVIDER_MOCK') === 'true';

    this.logger.log(`Giftbit Dispatching: Order=${orderId}, Amount=₹${amountInr}`);

    if (!apiKey || apiKey.startsWith('replace_with_') || apiKey.includes('test_token')) {
      if (allowMock) {
        this.logger.warn(`ALLOW_PROVIDER_MOCK=true: simulating Giftbit fulfillment for Order=${orderId}`);
        return {
          success: true,
          voucherCode: `GB-DEV-${orderId.slice(0, 8).toUpperCase()}`,
          voucherPin: '1234',
          providerReference: `GB-DEV-${Date.now()}`,
          isRetryable: false,
        };
      }
      return {
        success: false,
        providerReference: '',
        error: 'GIFTBIT_API_KEY is not configured with a live credential',
        isRetryable: false,
      };
    }

    const brandCode =
      this.configService.get<string>('GIFTBIT_DEFAULT_BRAND_CODE') || 'amazonin';

    const payload = {
      id: orderId,
      brand_codes: [brandCode],
      price_in_cents: amountInr * 100,
      contacts: [
        {
          email: recipient.includes('@') ? recipient : undefined,
          firstname: 'Rewards',
          lastname: 'Member',
        },
      ],
      delivery_type: 'SHORTLINK',
    };

    try {
      const response = await fetch(`${baseUrl}/campaign`, {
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
          providerReference: String(data?.campaign?.uuid || ''),
          error: `Giftbit API error (${response.status}): ${data?.error?.message || data?.info?.message || response.statusText}`,
          isRetryable,
        };
      }

      const giftLink =
        data?.gifts?.[0]?.shortlink ||
        data?.campaign?.uuid ||
        data?.info?.code ||
        orderId;

      return {
        success: true,
        voucherCode: String(giftLink),
        voucherPin: data?.gifts?.[0]?.pin ? String(data.gifts[0].pin) : 'N/A',
        providerReference: String(data?.campaign?.uuid || `GB-${Date.now()}`),
        isRetryable: false,
      };
    } catch (error: any) {
      this.logger.error(`Giftbit network error for Order=${orderId}: ${error.message}`);
      return {
        success: false,
        providerReference: '',
        error: `Giftbit network failure: ${error.message}`,
        isRetryable: true,
      };
    }
  }
}
