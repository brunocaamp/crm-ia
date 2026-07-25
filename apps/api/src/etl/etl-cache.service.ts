import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';

const DEFAULT_TTL_SECONDS = 300;

function defaultTtlSeconds(): number {
  const value = Number(process.env.ETL_CACHE_TTL_SECONDS ?? '');
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TTL_SECONDS;
}

// Cache de resposta de fonte externa (F2-T2). Reduz chamada repetida — o mesmo
// job reprocessado, ou dois jobs com janelas sobrepostas, nao batem duas vezes
// na API do provedor (que e justamente o recurso escasso e rate-limitado).
//
// A chave SEMPRE inclui o tenant: dois tenants consultando "a mesma" URL usam
// credenciais diferentes e enxergam contas diferentes. Servir o cache de um
// para o outro seria vazamento de dados, nao otimizacao. Mesma regra do cache
// de F1-T6 (services/ai/src/ai/mcp_servers/cache.py).
@Injectable()
export class EtlCacheService {
  private readonly logger = new Logger(EtlCacheService.name);

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  key(source: string, tenantId: string, parts: unknown): string {
    const hash = createHash('sha256')
      .update(JSON.stringify(parts))
      .digest('hex');
    return `etl:cache:${source}:${tenantId}:${hash}`;
  }

  async get<T>(key: string): Promise<T | null> {
    const raw = await this.redis.get(key);
    if (raw === null) {
      return null;
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      // Entrada corrompida nao pode derrubar a ingestao: trata como miss.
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
