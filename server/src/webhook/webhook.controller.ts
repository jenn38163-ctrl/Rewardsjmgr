import {
  Controller,
  Post,
  Body,
  Headers,
  Req,
  HttpCode,
  HttpStatus,
  Logger,
  UnauthorizedException,
  BadRequestException,
  InternalServerErrorException,
  RawBodyRequest,
} from '@nestjs/common';
import { Request } from 'express';
import * as crypto from 'crypto';
import { WebhookService, LocalWebhookEventDto } from './webhook.service';

@Controller('webhooks')
export class WebhookController {
  private readonly logger = new Logger(WebhookController.name);

  constructor(private readonly webhookService: WebhookService) {}

  @Post('zendit')
  @HttpCode(HttpStatus.OK)
  async handleZenditWebhook(
    @Headers('x-zendit-signature') signature: string,
    @Req() req: RawBodyRequest<Request>,
  ) {
    if (!req.rawBody || !signature) {
      throw new BadRequestException('Missing raw body or signature header');
    }

    const secret = process.env.ZENDIT_WEBHOOK_SECRET;
    if (!secret) {
      this.logger.error('ZENDIT_WEBHOOK_SECRET is not configured');
      throw new InternalServerErrorException('Webhook verification secret not configured');
    }

    this.verifyHmacSignature(req.rawBody, signature, secret);
    return await this.webhookService.processZenditEvent(req.body);
  }

  @Post('giftbit')
  @HttpCode(HttpStatus.OK)
  async handleGiftbitWebhook(
    @Headers('x-giftbit-signature') signature: string,
    @Req() req: RawBodyRequest<Request>,
  ) {
    if (!req.rawBody || !signature) {
      throw new BadRequestException('Missing raw body or signature header');
    }

    const secret = process.env.GIFTBIT_WEBHOOK_SECRET;
    if (!secret) {
      this.logger.error('GIFTBIT_WEBHOOK_SECRET is not configured');
      throw new InternalServerErrorException('Webhook verification secret not configured');
    }

    this.verifyHmacSignature(req.rawBody, signature, secret);
    return await this.webhookService.processGiftbitEvent(req.body);
  }

  @Post('provider')
  @HttpCode(HttpStatus.OK)
  async handleProviderWebhook(
    @Headers('x-provider-signature') signature: string,
    @Req() req: RawBodyRequest<Request>,
  ) {
    if (!req.rawBody || !signature) {
      throw new BadRequestException('Missing raw body or signature header');
    }

    const event = req.body as LocalWebhookEventDto;
    const secret =
      event?.provider === 'GIFTBIT'
        ? process.env.GIFTBIT_WEBHOOK_SECRET
        : process.env.ZENDIT_WEBHOOK_SECRET;

    if (!secret) {
      this.logger.error(`Webhook secret not configured for provider ${event?.provider}`);
      throw new InternalServerErrorException('Webhook verification secret not configured');
    }

    this.verifyHmacSignature(req.rawBody, signature, secret);
    return await this.webhookService.handleIncomingWebhook(event);
  }

  private verifyHmacSignature(rawBody: Buffer, providedSig: string, secret: string) {
    const normalizedProvided = providedSig.startsWith('sha256=')
      ? providedSig.slice(7).trim()
      : providedSig.trim();

    const expectedSig = crypto
      .createHmac('sha256', secret)
      .update(rawBody)
      .digest('hex');

    const providedBuf = Buffer.from(normalizedProvided, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');

    if (
      providedBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      this.logger.warn('Webhook HMAC signature verification failed');
      throw new UnauthorizedException('Invalid webhook HMAC signature');
    }
  }
}
