import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type Redis from 'ioredis';
import type { Role } from '../authz/role';
import { REDIS_CLIENT } from '../redis/redis.module';

export interface AccessTokenPayload {
  sub: string;
  tenantId: string;
  role: Role;
}

interface RefreshTokenRecord {
  userId: string;
  tenantId: string;
}

// TTLs em segundos (nao dias) de proposito: testes de integracao de
// expiracao sobrescrevem essas envs para valores pequenos (ex.: 1s) e
// validam expiracao de verdade, sem mock de relogio.
function accessSecret(): string {
  return (
    process.env.JWT_ACCESS_SECRET ?? 'dev-insecure-access-secret-change-me'
  );
}

function accessTtlSeconds(): number {
  return Number(process.env.JWT_ACCESS_TTL_SECONDS ?? 900);
}

function refreshTtlSeconds(): number {
  return Number(process.env.REFRESH_TOKEN_TTL_SECONDS ?? 60 * 60 * 24 * 30);
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

@Injectable()
export class TokenService {
  constructor(
    private readonly jwt: JwtService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async signAccessToken(payload: AccessTokenPayload): Promise<string> {
    return this.jwt.signAsync(
      { ...payload },
      { secret: accessSecret(), expiresIn: accessTtlSeconds() },
    );
  }

  async verifyAccessToken(token: string): Promise<AccessTokenPayload> {
    try {
      return await this.jwt.verifyAsync<AccessTokenPayload>(token, {
        secret: accessSecret(),
      });
    } catch {
      throw new UnauthorizedException('Access token invalido ou expirado');
    }
  }

  // Token opaco (nao-JWT) guardado no Redis como hash — nunca o token cru —
  // para que um dump/leitura do Redis nao exponha tokens utilizaveis.
  async issueRefreshToken(userId: string, tenantId: string): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    const record: RefreshTokenRecord = { userId, tenantId };
    await this.redis.set(
      `refresh:${hashToken(token)}`,
      JSON.stringify(record),
      'EX',
      refreshTtlSeconds(),
    );
    return token;
  }

  // Consome (deleta) o token antigo antes de devolver os dados — quem chama
  // e responsavel por emitir um refresh token novo (rotacao). Reuso de um
  // token ja consumido cai direto no "nao encontrado".
  async consumeRefreshToken(token: string): Promise<RefreshTokenRecord> {
    const key = `refresh:${hashToken(token)}`;
    const raw = await this.redis.get(key);
    if (!raw) {
      throw new UnauthorizedException('Refresh token invalido ou expirado');
    }
    await this.redis.del(key);
    return JSON.parse(raw) as RefreshTokenRecord;
  }

  // Logout de verdade: sem isso deletar o estado no Redis, "logout" seria
  // so teatro (o token continuaria valido ate expirar sozinho).
  async revokeRefreshToken(token: string): Promise<void> {
    await this.redis.del(`refresh:${hashToken(token)}`);
  }
}
