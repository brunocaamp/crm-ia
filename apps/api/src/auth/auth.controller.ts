import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { Public } from '../authz/public.decorator';
import { AuthService, SessionTokens } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { LogoutDto } from './dto/logout.dto';
import { RefreshDto } from './dto/refresh.dto';
import { SignupDto } from './dto/signup.dto';
import type { AccessTokenPayload } from './token.service';

interface AuthenticatedRequest extends Request {
  user: AccessTokenPayload;
}

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public()
  @Post('signup')
  signup(@Body() dto: SignupDto): Promise<SessionTokens> {
    return this.authService.signup(dto);
  }

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(@Body() dto: LoginDto): Promise<SessionTokens> {
    return this.authService.login(dto);
  }

  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  refresh(@Body() dto: RefreshDto): Promise<SessionTokens> {
    return this.authService.refresh(dto);
  }

  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  logout(@Body() dto: LogoutDto): Promise<void> {
    return this.authService.logout(dto);
  }

  // Protegida pelo JwtAuthGuard global (sem @Public). Prova que o token
  // emitido e validavel e consumivel em uso real.
  @Get('me')
  me(@Req() req: AuthenticatedRequest): {
    userId: string;
    tenantId: string;
    role: string;
  } {
    return {
      userId: req.user.sub,
      tenantId: req.user.tenantId,
      role: req.user.role,
    };
  }
}
