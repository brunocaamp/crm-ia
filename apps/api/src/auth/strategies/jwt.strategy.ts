import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { AccessTokenPayload } from '../token.service';

function accessSecret(): string {
  return (
    process.env.JWT_ACCESS_SECRET ?? 'dev-insecure-access-secret-change-me'
  );
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor() {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: accessSecret(),
    });
  }

  // O retorno vira req.user. Payload ja validado/assinado — inclui o papel,
  // consumido pelo RolesGuard e pelo TenantContextInterceptor.
  validate(payload: AccessTokenPayload): AccessTokenPayload {
    return payload;
  }
}
