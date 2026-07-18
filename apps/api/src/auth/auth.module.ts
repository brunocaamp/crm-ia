import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { DbModule } from '../db/db.module';
import { RedisModule } from '../redis/redis.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { PasswordService } from './password.service';
import { RateLimitService } from './rate-limit.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { TokenService } from './token.service';

// Secret/TTL sao lidos do env por TokenService/JwtStrategy a cada uso — o
// JwtModule fica sem config default de proposito (nunca usar seu signer).
@Module({
  imports: [DbModule, RedisModule, PassportModule, JwtModule.register({})],
  controllers: [AuthController],
  providers: [
    AuthService,
    PasswordService,
    TokenService,
    RateLimitService,
    JwtStrategy,
    JwtAuthGuard,
  ],
})
export class AuthModule {}
