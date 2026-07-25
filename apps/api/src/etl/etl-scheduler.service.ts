import { randomBytes, randomUUID } from 'node:crypto';
import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { EventEnvelope } from '@crm-ia/shared';
import type Redis from 'ioredis';
import { EVENT_BUS, type EventPublisher } from '../bus/event-bus.interface';
import type { MetricGranularity } from '../db/schema/metrics';
import { REDIS_CLIENT } from '../redis/redis.module';
import { EtlJobsService, type EtlJobRow } from './etl-jobs.service';

// Contrato do evento definido no PUBLISHER (mesma direcao de memory.service.ts
// e data-source-refresh.service.ts): o consumer importa daqui.
export const ETL_JOB_REQUESTED_TOPIC = 'etl.job.requested';

export interface EtlJobRequestedPayload {
  jobId: string;
  source: string;
  accountId: string;
}

const SCHEDULE_KEY = 'etl:schedule';
const SCHEDULE_CONFIG_KEY = 'etl:schedule:cfg';
const LOCK_KEY = 'etl:schedule:lock';
const LOCK_TTL_MS = 60_000;
const BATCH_LIMIT = 50;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// Libera o lock so se ainda for nosso (compare-and-del atomico).
const RELEASE_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export interface ScheduleConfig {
  granularity: MetricGranularity;
  intervalSeconds: number;
  // Quantos periodos completos re-puxar a cada rodada. >1 DE PROPOSITO: as
  // plataformas revisam metricas recentes por alguns dias, e reprocessar e
  // barato porque a ingestao e idempotente.
  lookbackPeriods: number;
}

export interface RunDueSummary {
  processed: number;
  skippedLock: boolean;
  jobIds: string[];
}

function member(tenantId: string, source: string, accountId: string): string {
  return `${tenantId}:${source}:${accountId}`;
}

function parseMember(
  value: string,
): { tenantId: string; source: string; accountId: string } | null {
  const parts = value.split(':');
  if (parts.length < 3) {
    return null;
  }
  // accountId pode conter ':' (ex.: urn de conta) — junta o resto de volta.
  const [tenantId, source, ...rest] = parts;
  return { tenantId, source, accountId: rest.join(':') };
}

// Janela a puxar: so periodos COMPLETOS (nao ingere o periodo em curso, que
// ainda esta mudando). `end` e o inicio do periodo atual; `start` recua
// lookbackPeriods.
export function computeWindow(
  now: Date,
  config: ScheduleConfig,
): { start: Date; end: Date } {
  const step = config.granularity === 'hour' ? HOUR_MS : DAY_MS;
  const end = Math.floor(now.getTime() / step) * step;
  const start = end - Math.max(1, config.lookbackPeriods) * step;
  return { start: new Date(start), end: new Date(end) };
}

// Disparo agendado do ETL (F2-T2) — pull, nunca realtime.
//
// O "quando" mora num ZSET no Redis (score = proxima execucao), mesmo padrao
// ja aprovado no refresh de tokens da F2-T1: o `app_user` NUNCA varre fontes
// cross-tenant no Postgres. O indice cross-tenant e o ZSET; a execucao em si e
// estritamente por-tenant (o tenant sai do membro e desce explicito). O lock
// Redis garante single-flight entre replicas.
@Injectable()
export class EtlSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EtlSchedulerService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Inject(EVENT_BUS) private readonly eventBus: EventPublisher,
    private readonly jobs: EtlJobsService,
  ) {}

  onModuleInit(): void {
    // Desligado por padrao: liga so com ETL_SCHEDULER_INTERVAL_SECONDS > 0
    // (producao). Testes chamam runDue() direto com um `now` controlado.
    const seconds = Number(process.env.ETL_SCHEDULER_INTERVAL_SECONDS ?? 0);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return;
    }
    this.timer = setInterval(() => {
      void this.runDue().catch((error) =>
        this.logger.error(`runDue falhou: ${String(error)}`),
      );
    }, seconds * 1000);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
    }
  }

  // Passa uma fonte/conta a ser puxada periodicamente.
  async enroll(
    tenantId: string,
    source: string,
    accountId: string,
    config: ScheduleConfig,
    nextRunAt: Date = new Date(),
  ): Promise<void> {
    const key = member(tenantId, source, accountId);
    await this.redis.hset(SCHEDULE_CONFIG_KEY, key, JSON.stringify(config));
    await this.redis.zadd(SCHEDULE_KEY, String(nextRunAt.getTime()), key);
  }

  async unenroll(
    tenantId: string,
    source: string,
    accountId: string,
  ): Promise<void> {
    const key = member(tenantId, source, accountId);
    await this.redis.zrem(SCHEDULE_KEY, key);
    await this.redis.hdel(SCHEDULE_CONFIG_KEY, key);
  }

  // Cria/reusa o job da janela e publica o evento. Caminho unico do request
  // manual (controller) e do sweeper — quem executa e sempre o worker.
  async enqueueAndPublish(
    tenantId: string,
    input: {
      source: string;
      accountId: string;
      windowStart: Date;
      windowEnd: Date;
      granularity: MetricGranularity;
    },
  ): Promise<EtlJobRow> {
    const job = await this.jobs.enqueue(tenantId, input);
    const envelope: EventEnvelope<EtlJobRequestedPayload> = {
      eventId: randomUUID(),
      type: ETL_JOB_REQUESTED_TOPIC,
      tenantId,
      occurredAt: new Date().toISOString(),
      payload: {
        jobId: job.id,
        source: job.source,
        accountId: job.accountId,
      },
    };
    await this.eventBus.publish(ETL_JOB_REQUESTED_TOPIC, envelope);
    return job;
  }

  // Enfileira as fontes vencidas (nextRunAt <= now) e reagenda. Single-flight.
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
      return { processed: 0, skippedLock: true, jobIds: [] };
    }

    const jobIds: string[] = [];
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
        const parsed = parseMember(entry);
        const rawConfig = await this.redis.hget(SCHEDULE_CONFIG_KEY, entry);
        if (!parsed || !rawConfig) {
          // Membro orfao (config perdida): sai do agendamento em vez de
          // reprocessar para sempre com dados incompletos.
          await this.redis.zrem(SCHEDULE_KEY, entry);
          continue;
        }
        const config = JSON.parse(rawConfig) as ScheduleConfig;

        try {
          const window = computeWindow(new Date(now), config);
          const job = await this.enqueueAndPublish(parsed.tenantId, {
            source: parsed.source,
            accountId: parsed.accountId,
            windowStart: window.start,
            windowEnd: window.end,
            granularity: config.granularity,
          });
          jobIds.push(job.id);
          await this.redis.zadd(
            SCHEDULE_KEY,
            String(now + config.intervalSeconds * 1000),
            entry,
          );
        } catch (error) {
          // Nao trava o batch inteiro: fica agendado para o proximo tick.
          this.logger.error(`agendamento de ${entry} falhou: ${String(error)}`);
        }
      }
    } finally {
      await this.redis.eval(RELEASE_LOCK_LUA, 1, LOCK_KEY, token);
    }
    return { processed: jobIds.length, skippedLock: false, jobIds };
  }
}
