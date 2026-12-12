import { Module } from '@nestjs/common';
import { AuthGuard, FirebaseAuthGuard } from './auth.guard';
import { AdminGuard } from './admin.guard';

@Module({
  providers: [AuthGuard, FirebaseAuthGuard, AdminGuard],
  exports: [AuthGuard, FirebaseAuthGuard, AdminGuard],
})
export class AuthModule {}
