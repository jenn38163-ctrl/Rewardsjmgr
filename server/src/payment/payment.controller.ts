import {
  Controller,
  Post,
  Body,
  Headers,
  Req,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { IsInt, IsPositive, IsString, IsNotEmpty, Length } from 'class-validator';
import { AuthGuard, AuthenticatedRequest } from '../auth/auth.guard';
import { PaymentService } from './payment.service';

export class GooglePayTopUpRequestDto {
  @IsInt()
  @IsPositive()
  amountCents: number;

  @IsString()
  @Length(3, 3)
  currency: string;

  @IsString()
  @IsNotEmpty()
  googlePayToken: string;
}

@Controller('payments')
@UseGuards(AuthGuard)
export class PaymentController {
  constructor(private readonly paymentService: PaymentService) {}

  @Post('google-pay/top-up')
  async topUpWithGooglePay(
    @Req() req: AuthenticatedRequest,
    @Headers('idempotency-key') idempotencyKey: string,
    @Body() body: GooglePayTopUpRequestDto,
  ) {
    if (!idempotencyKey || idempotencyKey.trim().length < 16) {
      throw new BadRequestException('Valid Idempotency-Key header is required');
    }

    return this.paymentService.processGooglePayTopUp({
      userId: req.user.uid,
      amountCents: body.amountCents,
      currency: body.currency.toUpperCase(),
      googlePayToken: body.googlePayToken,
      idempotencyKey: idempotencyKey.trim(),
    });
  }
}
