import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ProviderService } from './provider.service';
import { ZenditAdapter } from './zendit.adapter';
import { GiftbitAdapter } from './giftbit.adapter';
import { FulfillmentRetryService } from './fulfillment-retry.service';
import { RedisModule } from '../redis/redis.module';
import { LedgerModule } from '../ledger/ledger.module';
import { DbModule } from '../db/db.module';

@Module({
  imports: [ConfigModule, RedisModule, LedgerModule, DbModule],
  providers: [ProviderService, ZenditAdapter, GiftbitAdapter, FulfillmentRetryService],
  exports: [ProviderService, FulfillmentRetryService],
})
export class ProviderModule {}
