import {
  Controller,
  Get,
  Post,
  Body,
  UseGuards,
  Request,
  HttpCode,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { WalletService } from './wallet.service';
import { AuthGuard, AuthenticatedRequest } from '../auth/auth.guard';
import { AdminGuard } from '../auth/admin.guard';

@Controller('wallet')
@UseGuards(AuthGuard)
export class WalletController {
  private readonly logger = new Logger(WalletController.name);

  constructor(private readonly walletService: WalletService) {}

  @Get('balance')
  async getBalance(@Request() req: AuthenticatedRequest) {
    const userId = req.user.uid;
    return await this.walletService.getBalance(userId);
  }

  @Post('passes/loyalty')
  @HttpCode(HttpStatus.OK)
  async createLoyaltyPass(@Request() req: AuthenticatedRequest) {
    return await this.walletService.createLoyaltyPassJwt(
      req.user.uid,
      req.user.email,
    );
  }

  @Post('device-push')
  @HttpCode(HttpStatus.OK)
  async registerDevicePush(
    @Body('token') token: string,
    @Body('platform') platform: string,
    @Request() req: AuthenticatedRequest,
  ) {
    return await this.walletService.registerDevicePushToken(
      req.user.uid,
      token,
      platform || 'ANDROID',
    );
  }

  @Post('topup')
  @UseGuards(AdminGuard)
  @HttpCode(HttpStatus.OK)
  async adminTopUp(
    @Body('userId') targetUserId: string,
    @Body('amountInr') amountInr: number,
    @Request() req: AuthenticatedRequest,
  ) {
    const userId = targetUserId || req.user.uid;
    return await this.walletService.topUp(userId, amountInr);
  }

  @Get('audit')
  @UseGuards(AdminGuard)
  async getAuditTrail() {
    this.logger.log(`Fetching system double-entry audit logs...`);
    return await this.walletService.getAuditTrail();
  }

  @Get('accounts')
  @UseGuards(AdminGuard)
  async getChartOfAccounts() {
    this.logger.log(`Fetching chart of accounts...`);
    return await this.walletService.getChartOfAccounts();
  }
}
