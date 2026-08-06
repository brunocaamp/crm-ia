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
import { REDIS_CLIENT } from '../redis/redis.module';
import {
  AutomationRunsService,
  type AutomationRunRow,
  type AutomationTriggerKind,
} from './automation-runs.service';
import {
  AUTOMATION_RUN_REQUESTED_TOPIC,
  type AutomationRunRequestedPayload,
} from './automation.events';
import { AutomationLookupService } from './automation-lookup.service';
import { AutomationKillSwitchService } from './kill-switch.service';
import { localMinuteKey, nextCronRun } from './runtime/cron-next';
import { automationLimits } from './runtime/guardrails';
import type { AutomationSpec } from './spec/automation-spec';

const SCHEDULE_KEY = 'automations:schedule';
const LOCK_KEY = 'automations:schedule:lock';
const LOCK_TTL_MS = 60_000;
const BATCH_LIMIT = 100;

// Libera o lock so se ainda for nosso (compare-and-del atomico).
const RELEASE_LOCK_LUA =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export interface EnqueueResult {
  run: AutomationRunRow;
  // `false` = nao ha trabalho novo a fazer (ja existia, kill switch ligado ou
  // teto do tenant atingido). Quem chama nao publica evento nesse caso.
  published: boolean;
  reason?: string;
}

export interface RunDueSummary {
  processed: number;
  skippedLock: boolean;
  runIds: string[];
}

function member(tenantId: string, automationId: string): string {
  return `${tenantId}:${automationId}`;
}

function parseMember(
  value: string,
): { tenantId: string; automationId: string } | null {
  const parts = value.split(':');
  return parts.length === 2
    ? { tenantId: parts[0], automationId: parts[1] }
    : null;
}

// Agendamento durável das automações (F3-T5).
//
// O "quando" mora num ZSET do Redis (score = instante do próximo disparo),
// mesmo padrão já aprovado no refresh de tokens (F2-T1) e no ETL (F2-T2): o
// `app_user` NUNCA varre automações cross-tenant no Postgres. O índice
// cross-tenant é o ZSET; a execução é estritamente por-tenant (o tenant sai do
// membro e desce explícito). O lock garante single-flight entre réplicas.
//
// 🔴 A DURABILIDADE da execução não vem daqui: vem da linha em `automation_runs`
// (Postgres) + do redelivery do Redis Streams. O ZSET é índice, não verdade —
// a fonte de verdade de quais automações existem e estão ativas é a tabela
// `automations`, e cada disparo a relê. Trade-off documentado (igual F2-T1):
// perder o Redis órfã os agendamentos; re-ativar a automação reagenda.
@Injectable()
export class AutomationSchedulerService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(AutomationSchedulerService.name);
  private timer?: NodeJS.Timeout;

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Inject(EVENT_BUS) private readonly eventBus: EventPublisher,
    private readonly runs: AutomationRunsService,
    private readonly lookup: AutomationLookupService,
    private readonly killSwitch: AutomationKillSwitchService,
  ) {}

  onModuleInit(): void {
    // Desligado por padrão: liga só com AUTOMATION_SCHEDULER_INTERVAL_SECONDS
    // > 0 (produção). Testes chamam runDue() direto com um `now` controlado.
    const seconds = Number(
      process.env.AUTOMATION_SCHEDULER_INTERVAL_SECONDS ?? 0,
    );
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

  /** Agenda o próximo disparo. Gatilho por evento não entra no ZSET. */
  async enroll(
    tenantId: string,
    automationId: string,
    spec: AutomationSpec,
    from: Date = new Date(),
  ): Promise<Date | null> {
    if (spec.trigger.type !== 'cron') {
      await this.unenroll(tenantId, automationId);
      return null;
    }
    const next = nextCronRun(
      spec.trigger.expression,
      from,
      spec.trigger.timezone ?? 'UTC',
    );
    if (!next) {
      // Cron válido mas sem próximo disparo (ex.: 30 de fevereiro): não fica
      // no índice fingindo que vai rodar.
      this.logger.warn(
        `automacao ${automationId}: cron "${spec.trigger.expression}" nao tem proximo disparo`,
      );
      await this.unenroll(tenantId, automationId);
      return null;
    }
    await this.redis.zadd(
      SCHEDULE_KEY,
      String(next.getTime()),
      member(tenantId, automationId),
    );
    return next;
  }

  async unenroll(tenantId: string, automationId: string): Promise<void> {
    await this.redis.zrem(SCHEDULE_KEY, member(tenantId, automationId));
  }

  async nextRunAt(
    tenantId: string,
    automationId: string,
  ): Promise<Date | null> {
    const score = await this.redis.zscore(
      SCHEDULE_KEY,
      member(tenantId, automationId),
    );
    return score === null ? null : new Date(Number(score));
  }

  /**
   * Caminho ÚNICO de criação de execução (cron, evento e disparo manual).
   *
   * Concentrar aqui é o que faz os guardrails valerem para os três: kill switch
   * e teto por tenant são checados antes de qualquer trabalho, e o run é criado
   * mesmo quando bloqueado — um guardrail que dispara em silêncio não é
   * auditável.
   */
  async enqueueAndPublish(
    tenantId: string,
    input: {
      automationId: string;
      automationVersion: number;
      spec: AutomationSpec;
      triggerKind: AutomationTriggerKind;
      dedupeKey: string;
      scheduledAt: Date;
    },
  ): Promise<EnqueueResult> {
    const { run, created } = await this.runs.enqueue(tenantId, input);
    if (!created) {
      // Mesmo horário nominal/mesmo evento: nada a fazer (idempotência).
      return { run, published: false, reason: 'execucao ja registrada' };
    }

    const kill = await this.killSwitch.stoppedFor(tenantId);
    if (kill.stopped) {
      const reason = kill.reason ?? 'kill switch ligado';
      await this.runs.markSkipped(tenantId, run.id, reason);
      return { run, published: false, reason };
    }

    if (!(await this.reserveSlot(tenantId))) {
      const reason = `teto de ${automationLimits().maxRunsPerTenantHour} execucoes por hora atingido`;
      await this.runs.markSkipped(tenantId, run.id, reason);
      this.logger.warn(`tenant ${tenantId}: ${reason}`);
      return { run, published: false, reason };
    }

    const envelope: EventEnvelope<AutomationRunRequestedPayload> = {
      eventId: randomUUID(),
      type: AUTOMATION_RUN_REQUESTED_TOPIC,
      tenantId,
      occurredAt: new Date().toISOString(),
      payload: { automationId: input.automationId, runId: run.id },
    };
    await this.eventBus.publish(AUTOMATION_RUN_REQUESTED_TOPIC, envelope);
    return { run, published: true };
  }

  /**
   * Dispara as automações vencidas (próximo disparo <= now) e reagenda.
   * Single-flight pelo lock; chamável direto nos testes com `now` controlado.
   */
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
      return { processed: 0, skippedLock: true, runIds: [] };
    }

    const runIds: string[] = [];
    try {
      const due = await this.redis.zrangebyscore(
        SCHEDULE_KEY,
        '-inf',
        now,
        'WITHSCORES',
        'LIMIT',
        0,
        limit,
      );
      for (let i = 0; i < due.length; i += 2) {
        const entry = due[i];
        const scheduledAt = new Date(Number(due[i + 1]));
        try {
          const runId = await this.fire(entry, scheduledAt, now);
          if (runId) runIds.push(runId);
        } catch (error) {
          // Não trava o batch inteiro: fica para o próximo tick.
          this.logger.error(`disparo de ${entry} falhou: ${String(error)}`);
        }
      }
    } finally {
      await this.redis.eval(RELEASE_LOCK_LUA, 1, LOCK_KEY, token);
    }
    return { processed: runIds.length, skippedLock: false, runIds };
  }

  private async fire(
    entry: string,
    scheduledAt: Date,
    now: number,
  ): Promise<string | null> {
    const parsed = parseMember(entry);
    if (!parsed) {
      await this.redis.zrem(SCHEDULE_KEY, entry);
      return null;
    }

    // A verdade é o Postgres: pausada, apagada ou virada para gatilho de evento
    // sai do índice (auto-cura de um ZSET desatualizado).
    const automation = await this.lookup.findActive(
      parsed.tenantId,
      parsed.automationId,
    );
    const spec = automation?.spec as AutomationSpec | undefined;
    if (!automation || !spec || spec.trigger.type !== 'cron') {
      await this.redis.zrem(SCHEDULE_KEY, entry);
      return null;
    }

    const timezone = spec.trigger.timezone ?? 'UTC';
    const result = await this.enqueueAndPublish(parsed.tenantId, {
      automationId: automation.id,
      automationVersion: automation.version,
      spec,
      triggerKind: 'cron',
      // Identidade do disparo = minuta LOCAL. Dois ticks do sweeper para o
      // mesmo horário nominal reusam a mesma linha em vez de notificar 2x.
      dedupeKey: `cron:${localMinuteKey(scheduledAt, timezone)}`,
      scheduledAt,
    });

    // Reagenda a partir do MAIOR entre o horário previsto e agora: um sweeper
    // atrasado não pode reagendar para o passado e entrar em loop apertado.
    const base = new Date(Math.max(scheduledAt.getTime(), now));
    const next = nextCronRun(spec.trigger.expression, base, timezone);
    if (next) {
      await this.redis.zadd(SCHEDULE_KEY, String(next.getTime()), entry);
    } else {
      await this.redis.zrem(SCHEDULE_KEY, entry);
    }
    return result.published ? result.run.id : null;
  }

  /**
   * Teto de execuções por tenant por hora. Contador no Redis com janela por
   * hora (`automations:runs:{tenant}:{YYYY-MM-DDTHH}`) — a chave inclui o
   * tenant, então o teto de um NUNCA pune o outro.
   *
   * Fail-safe ao contrário do kill switch: se o Redis falhar aqui, a execução
   * segue (o teto é proteção de carga, não de segurança; barrar tudo por um
   * contador indisponível calaria alertas legítimos).
   */
  private async reserveSlot(tenantId: string): Promise<boolean> {
    const hour = new Date().toISOString().slice(0, 13);
    const key = `automations:runs:${tenantId}:${hour}`;
    try {
      const used = await this.redis.incr(key);
      if (used === 1) {
        await this.redis.expire(key, 3900);
      }
      return used <= automationLimits().maxRunsPerTenantHour;
    } catch (error) {
      this.logger.error(
        `contador de execucoes indisponivel para ${tenantId}: ${String(error)}`,
      );
      return true;
    }
  }
}
