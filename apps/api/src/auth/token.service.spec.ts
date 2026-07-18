import { JwtService } from '@nestjs/jwt';
import type Redis from 'ioredis';
import { Role } from '../authz/role';
import { TokenService } from './token.service';

// Fake minimo do subconjunto da API do ioredis usado pelo TokenService —
// unit test nao precisa de Redis de verdade (isso fica no e2e).
class FakeRedis {
  private readonly store = new Map<
    string,
    { value: string; expiresAt: number }
  >();

  set(key: string, value: string, _ex: 'EX', seconds: number): Promise<'OK'> {
    this.store.set(key, { value, expiresAt: Date.now() + seconds * 1000 });
    return Promise.resolve('OK');
  }

  get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry || entry.expiresAt < Date.now()) {
      return Promise.resolve(null);
    }
    return Promise.resolve(entry.value);
  }

  del(key: string): Promise<number> {
    return Promise.resolve(this.store.delete(key) ? 1 : 0);
  }
}

describe('TokenService', () => {
  let service: TokenService;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    service = new TokenService(
      new JwtService(),
      new FakeRedis() as unknown as Redis,
    );
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('access tokens', () => {
    it('signs and verifies a token, round-tripping the payload', async () => {
      const token = await service.signAccessToken({
        sub: 'user-1',
        tenantId: 'tenant-1',
        role: Role.OPERATOR,
      });
      const payload = await service.verifyAccessToken(token);
      expect(payload.sub).toBe('user-1');
      expect(payload.tenantId).toBe('tenant-1');
      expect(payload.role).toBe(Role.OPERATOR);
    });

    it('rejects a tampered token', async () => {
      const token = await service.signAccessToken({
        sub: 'user-1',
        tenantId: 'tenant-1',
        role: Role.USER,
      });
      const tampered = token.slice(0, -1) + (token.at(-1) === 'a' ? 'b' : 'a');
      await expect(service.verifyAccessToken(tampered)).rejects.toThrow(
        /invalido ou expirado/,
      );
    });

    it('rejects an expired token', async () => {
      process.env.JWT_ACCESS_TTL_SECONDS = '1';
      const token = await service.signAccessToken({
        sub: 'user-1',
        tenantId: 'tenant-1',
        role: Role.USER,
      });
      await new Promise((resolve) => setTimeout(resolve, 1100));
      await expect(service.verifyAccessToken(token)).rejects.toThrow(
        /invalido ou expirado/,
      );
    });
  });

  describe('refresh tokens', () => {
    it('issues and consumes a refresh token, returning the original data', async () => {
      const token = await service.issueRefreshToken('user-1', 'tenant-1');
      const record = await service.consumeRefreshToken(token);
      expect(record).toEqual({ userId: 'user-1', tenantId: 'tenant-1' });
    });

    it('rejects reuse of an already-consumed token (rotation)', async () => {
      const token = await service.issueRefreshToken('user-1', 'tenant-1');
      await service.consumeRefreshToken(token);
      await expect(service.consumeRefreshToken(token)).rejects.toThrow(
        /invalido ou expirado/,
      );
    });

    it('makes a revoked token unusable (logout)', async () => {
      const token = await service.issueRefreshToken('user-1', 'tenant-1');
      await service.revokeRefreshToken(token);
      await expect(service.consumeRefreshToken(token)).rejects.toThrow(
        /invalido ou expirado/,
      );
    });

    it('rejects an unknown token', async () => {
      await expect(
        service.consumeRefreshToken('not-a-real-token'),
      ).rejects.toThrow(/invalido ou expirado/);
    });
  });
});
