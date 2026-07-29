import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';

const DEFAULT_TTL_SECONDS = 60;

function defaultTtlSeconds(): number {
  const value = Number(process.env.DASHBOARD_CACHE_TTL_SECONDS ?? '');
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TTL_SECONDS;
}

// Cache de painel de dashboard (F2-T8). Mesmo padrao do EtlCacheService
// (F2-T2): SHA-256 dos parametros + prefixo, GET/SET EX. TTL curto de
// proposito — o ETL e pull agendado (o dado nao muda a cada segundo), mas 60s
// absorve a rajada normal de abrir um dashboard (varios widgets, varias abas,
// varios usuarios na mesma tela) sem servir numero muito velho.
//
// A chave SEMPRE inclui o tenant: dois tenants pedindo "os mesmos parametros"
// (comum — dashboards de contas diferentes olhando o mesmo periodo) nao podem
// compartilhar entrada, ou um leria o numero do outro. Mesma regra do cache do
// F2-T2/F1-T6.
@Injectable()
export class DashboardCacheService {
  private readonly logger = new Logger(DashboardCacheService.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  key(tenantId: string, parts: unknown): string {
    const hash = createHash('sha256')
      .update(JSON.stringify(parts))
      .digest('hex');
    return `dash:cache:${tenantId}:${hash}`;
  }

  async get<T>(key: string): Promise<T | null> {
    const raw = await this.redis.get(key);
    if (raw === null) {
      return null;
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      // Entrada corrompida nao pode derrubar o dashboard: trata como miss.
      this.logger.warn(`entrada de cache invalida em ${key} — ignorando`);
      return null;
    }
  }

  async set(
    key: string,
    value: unknown,
    ttlSeconds: number = defaultTtlSeconds(),
  ): Promise<void> {
    if (ttlSeconds <= 0) {
      return;
    }
    await this.redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
  }
}
