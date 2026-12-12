import { Controller, Post, Get, Param, Body, UseGuards, Request, HttpCode, HttpStatus, Logger } from '@nestjs/common';
import { IsIn, IsInt, IsNotEmpty, IsPositive, IsString, MaxLength } from 'class-validator';
import { OrderService } from './order.service';
import { FirebaseAuthGuard } from '../auth/auth.guard';

export class CreateOrderRequestDto {
  @IsIn(['GIFT_CARD', 'ESIM_PLAN', 'MOBILE_TOPUP'])
  itemType: 'GIFT_CARD' | 'ESIM_PLAN' | 'MOBILE_TOPUP';

  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  title: string;

  @IsInt()
  @IsPositive()
  amountInr: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  recipient: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  idempotencyKey: string;
}

@Controller('orders')
@UseGuards(FirebaseAuthGuard)
export class OrderController {
  private readonly logger = new Logger(OrderController.name);

  constructor(private readonly orderService: OrderService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async placeOrder(@Request() req, @Body() body: CreateOrderRequestDto) {
    const userId = req.user.uid;
    this.logger.log(`Order placement requested by User=${userId}`);

    return await this.orderService.createOrder({
      ...body,
      userId,
    });
  }

  @Post(':id/retry')
  @HttpCode(HttpStatus.OK)
  async retryOrder(@Request() req, @Param('id') id: string) {
    const userId = req.user.uid;
    this.logger.log(`Manual order retry requested for Order=${id} by User=${userId}`);
    return await this.orderService.retryOrder(id, userId);
  }

  @Get()
  async getMyOrders(@Request() req) {
    const userId = req.user.uid;
    this.logger.log(`Fetching orders for User=${userId}`);
    return await this.orderService.getUserOrders(userId);
  }
}
