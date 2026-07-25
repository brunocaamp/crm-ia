import { randomBytes } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';
import {
  DataSourceRefreshService,
  type RefreshOutcome,
} from './data-source-refresh.service';

const SCHEDULE_KEY = 'ds:refresh:schedule';
const LOCK_KEY = 'ds:refresh:lock';
const LOCK_TTL_MS = 60_000;
const BATCH_LIMIT = 50;

// Libera o lock só se ainda for nosso (compare-and-del atomico) — evita soltar
// o lock de outra rodada que ja o readquiriu.
const RELEASE_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export interface RunDueSummary {
  processed: number;
  skippedLock: boolean;
  outcomes: RefreshOutcome[];
}

function member(tenantId: string, connectionId: string): string {
  return `${tenantId}:${connectionId}`;
}

// Agendador do refresh (F2-T1). O "quando" vive num ZSET no Redis (score =
// refresh_at em epoch ms): ao conectar/renovar grava o membro; o sweeper le os
// vencidos e renova cada um SOB o proprio tenant (withTenant no serviço). O
// app_user nunca varre conexoes cross-tenant no Postgres — o indice cross-tenant
// e o ZSET, e a renovacao em si e estritamente tenant-scoped. O lock Redis
// garante single-flight entre replicas.
@Injectable()
export class RefreshSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RefreshSchedulerService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly refreshService: DataSourceRefreshService,
  ) {}

  onModuleInit(): void {
    // Intervalo desligado por padrao: liga so com DATA_SOURCE_REFRESH_INTERVAL_
    // SECONDS > 0 (producao). Testes chamam runDue() direto (deterministico);
    // o e2e sobe o app sem timer de fundo interferindo nas assercoes.
    const seconds = Number(
      process.env.DATA_SOURCE_REFRESH_INTERVAL_SECONDS ?? 0,
    );
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return;
    }
    this.timer = setInterval(() => {
      void this.runDue().catch((error) =>
        this.logger.error(`runDue falhou: ${String(error)}`),
      );
    }, seconds * 1000);
    // Nao segura o event loop vivo so por causa do sweeper.
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  async scheduleRefresh(
    tenantId: string,
    connectionId: string,
    refreshAt: Date,
  ): Promise<void> {
    await this.redis.zadd(
      SCHEDULE_KEY,
      String(refreshAt.getTime()),
      member(tenantId, connectionId),
    );
  }

  async unschedule(tenantId: string, connectionId: string): Promise<void> {
    await this.redis.zrem(SCHEDULE_KEY, member(tenantId, connectionId));
  }

  // Renova uma conexao e atualiza o ZSET conforme o desfecho. Reusado pelo
  // sweeper e pelo endpoint manual de refresh.
  async refreshAndReschedule(
    tenantId: string,
    connectionId: string,
  ): Promise<RefreshOutcome> {
    const outcome = await this.refreshService.refreshConnection(
      tenantId,
      connectionId,
    );
    if (outcome.status === 'refreshed') {
      await this.scheduleRefresh(tenantId, connectionId, outcome.refreshAt);
    } else {
      // gone (removida) ou broken (status=error + alerta ja publicado): sai do
      // agendamento. Reconectar reagenda.
      await this.unschedule(tenantId, connectionId);
    }
    return outcome;
  }

  // Processa as conexoes vencidas (refresh_at <= now). Single-flight via lock.
  async runDue(
    now: number = Date.now(),
    limit: number = BATCH_LIMIT,
  ): Promise<RunDueSummary> {
    const token = randomBytes(16).toString('hex');
    const acquired = await this.redis.set(
      LOCK_KEY,
      token,
      'PX',
      LOCK_TTL_MS,
      'NX',
    );
    if (acquired !== 'OK') {
      return { processed: 0, skippedLock: true, outcomes: [] };
    }

    const outcomes: RefreshOutcome[] = [];
    try {
      const due = await this.redis.zrangebyscore(
        SCHEDULE_KEY,
        '-inf',
        now,
        'LIMIT',
        0,
        limit,
      );
      for (const entry of due) {
        const sep = entry.indexOf(':');
        if (sep < 0) {
          await this.redis.zrem(SCHEDULE_KEY, entry);
          continue;
        }
        const tenantId = entry.slice(0, sep);
        const connectionId = entry.slice(sep + 1);
        try {
          outcomes.push(
            await this.refreshAndReschedule(tenantId, connectionId),
          );
        } catch (error) {
          // Erro inesperado (ex.: decrypt): loga e deixa agendado p/ o proximo
          // tick (nao trava o batch inteiro).
          this.logger.error(
            `refresh de ${entry} falhou inesperadamente: ${String(error)}`,
          );
        }
      }
    } finally {
      await this.redis.eval(RELEASE_LOCK_LUA, 1, LOCK_KEY, token);
    }
    return { processed: outcomes.length, skippedLock: false, outcomes };
  }
}
