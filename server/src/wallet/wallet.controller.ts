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
import { IsInt, IsNotEmpty, IsOptional, IsPositive, IsString, MaxLength } from 'class-validator';
import { WalletService } from './wallet.service';
import { AuthGuard, AuthenticatedRequest } from '../auth/auth.guard';
import { AdminGuard } from '../auth/admin.guard';

export class RegisterDevicePushDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(512)
  token: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  platform?: string;
}

export class AdminTopUpDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  userId?: string;

  @IsInt()
  @IsPositive()
  amountInr: number;
}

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
    @Body() body: RegisterDevicePushDto,
    @Request() req: AuthenticatedRequest,
  ) {
    return await this.walletService.registerDevicePushToken(
      req.user.uid,
      body.token,
      body.platform || 'ANDROID',
    );
  }

  @Post('topup')
  @UseGuards(AdminGuard)
  @HttpCode(HttpStatus.OK)
  async adminTopUp(
    @Body() body: AdminTopUpDto,
    @Request() req: AuthenticatedRequest,
  ) {
    const userId = body.userId || req.user.uid;
    return await this.walletService.topUp(userId, body.amountInr);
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
