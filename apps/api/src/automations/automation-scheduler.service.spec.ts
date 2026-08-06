import type { EventEnvelope } from '@crm-ia/shared';
import type Redis from 'ioredis';
import type { EventPublisher } from '../bus/event-bus.interface';
import type {
  AutomationLookupService,
  AutomationRow,
} from './automation-lookup.service';
import type {
  AutomationRunRow,
  AutomationRunsService,
  EnqueueRunInput,
} from './automation-runs.service';
import { AutomationSchedulerService } from './automation-scheduler.service';
import { AUTOMATION_RUN_REQUESTED_TOPIC } from './automation.events';
import type { AutomationKillSwitchService } from './kill-switch.service';
import type { AutomationSpec } from './spec/automation-spec';

const TENANT = 'tenant-A';
const AUTOMATION_ID = 'auto-1';

function spec(overrides: Partial<AutomationSpec> = {}): AutomationSpec {
  return {
    trigger: { type: 'cron', expression: '0 9 * * *' },
    source: 'meta_ads',
    metric: 'spend',
    condition: {
      operator: 'gt',
      threshold: 1000,
      filters: { level: 'account' },
    },
    action: { type: 'notify' },
    channels: ['in_app'],
    scope: {},
    ...overrides,
  };
}

// Redis falso com ZSET (+WITHSCORES), lock NX e contador — o suficiente para o
// scheduler (mesmo padrao do etl-scheduler.service.spec).
function fakeRedis() {
  const zset = new Map<string, number>();
  const kv = new Map<string, string>();
  const counters = new Map<string, number>();
  const redis = {
    zadd: jest.fn((_key: string, score: string, m: string) => {
      zset.set(m, Number(score));
      return 1;
    }),
    zrem: jest.fn((_key: string, m: string) => (zset.delete(m) ? 1 : 0)),
    zscore: jest.fn((_key: string, m: string) => {
      const score = zset.get(m);
      return score === undefined ? null : String(score);
    }),
    zrangebyscore: jest.fn(
      (
        _key: string,
        _min: string,
        max: number,
        _withScores: string,
        _limit: string,
        offset: number,
        count: number,
      ) =>
        [...zset.entries()]
          .filter(([, score]) => score <= Number(max))
          .sort((a, b) => a[1] - b[1])
          .slice(offset, offset + count)
          .flatMap(([m, score]) => [m, String(score)]),
    ),
    set: jest.fn(
      (key: string, val: string, _px: string, _ttl: number, nx?: string) => {
        if (nx === 'NX' && kv.has(key)) return null;
        kv.set(key, val);
        return 'OK';
      },
    ),
    eval: jest.fn((_lua: string, _n: number, key: string) => {
      kv.delete(key);
      return 1;
    }),
    incr: jest.fn((key: string) => {
      const next = (counters.get(key) ?? 0) + 1;
      counters.set(key, next);
      return next;
    }),
    expire: jest.fn(() => 1),
  };
  return { redis: redis as unknown as Redis, zset, kv, counters };
}

// Ledger falso que honra a UNIQUE (tenant, automacao, dedupeKey) — e essa
// restricao que faz a idempotencia do disparo.
function fakeRuns() {
  const byKey = new Map<string, AutomationRunRow>();
  let seq = 0;
  const skipped: { id: string; reason: string }[] = [];
  const enqueue = jest.fn((tenantId: string, input: EnqueueRunInput) => {
    const key = `${tenantId}:${input.automationId}:${input.dedupeKey}`;
    const existing = byKey.get(key);
    if (existing) {
      return Promise.resolve({ run: existing, created: false });
    }
    seq += 1;
    const run = {
      id: `run-${seq}`,
      tenantId,
      automationId: input.automationId,
      dedupeKey: input.dedupeKey,
      status: 'pending',
      scheduledAt: input.scheduledAt,
    } as AutomationRunRow;
    byKey.set(key, run);
    return Promise.resolve({ run, created: true });
  });
  const markSkipped = jest.fn((_t: string, id: string, reason: string) => {
    skipped.push({ id, reason });
    return Promise.resolve();
  });
  return {
    runs: { enqueue, markSkipped } as unknown as AutomationRunsService,
    enqueue,
    skipped,
  };
}

function build(
  options: { automation?: AutomationRow | null; stopped?: boolean } = {},
) {
  const { redis, zset, kv } = fakeRedis();
  const { runs, enqueue, skipped } = fakeRuns();

  const published: EventEnvelope<unknown>[] = [];
  const publish = jest.fn(
    (_topic: string, envelope: EventEnvelope<unknown>) => {
      published.push(envelope);
      return Promise.resolve();
    },
  );
  const bus = { publish } as unknown as EventPublisher;

  const automation =
    options.automation === undefined
      ? ({
          id: AUTOMATION_ID,
          tenantId: TENANT,
          version: 3,
          status: 'active',
          spec: spec(),
        } as AutomationRow)
      : options.automation;
  const findActive = jest.fn(() => Promise.resolve(automation));
  const lookup = { findActive } as unknown as AutomationLookupService;

  const stoppedFor = jest.fn(() =>
    Promise.resolve(
      options.stopped
        ? {
            stopped: true,
            scope: 'tenant' as const,
            reason: 'parado pelo admin',
          }
        : { stopped: false, scope: null, reason: null },
    ),
  );
  const killSwitch = { stoppedFor } as unknown as AutomationKillSwitchService;

  const service = new AutomationSchedulerService(
    redis,
    bus,
    runs,
    lookup,
    killSwitch,
  );
  return { service, zset, kv, published, enqueue, skipped, publish };
}

describe('AutomationSchedulerService', () => {
  const original = { ...process.env };
  afterEach(() => {
    process.env = { ...original };
  });

  describe('enroll', () => {
    it('agenda o proximo disparo do cron no ZSET', async () => {
      const t = build();
      const next = await t.service.enroll(
        TENANT,
        AUTOMATION_ID,
        spec(),
        new Date('2026-08-05T08:00:00Z'),
      );
      expect(next?.toISOString()).toBe('2026-08-05T09:00:00.000Z');
      expect(t.zset.get(`${TENANT}:${AUTOMATION_ID}`)).toBe(
        new Date('2026-08-05T09:00:00.000Z').getTime(),
      );
    });

    it('gatilho por EVENTO nao entra no agendamento', async () => {
      const t = build();
      const next = await t.service.enroll(
        TENANT,
        AUTOMATION_ID,
        spec({ trigger: { type: 'event', eventType: 'metrics.ingested' } }),
      );
      expect(next).toBe(null);
      expect(t.zset.size).toBe(0);
    });

    it('cron sem proximo disparo sai do indice (nao finge que vai rodar)', async () => {
      const t = build();
      const next = await t.service.enroll(
        TENANT,
        AUTOMATION_ID,
        spec({ trigger: { type: 'cron', expression: '0 0 30 2 *' } }),
      );
      expect(next).toBe(null);
      expect(t.zset.size).toBe(0);
    });
  });

  describe('runDue', () => {
    const fireAt = new Date('2026-08-05T09:00:00Z');

    async function enrolled(options: Parameters<typeof build>[0] = {}) {
      const t = build(options);
      await t.service.enroll(
        TENANT,
        AUTOMATION_ID,
        spec(),
        new Date('2026-08-05T08:00:00Z'),
      );
      return t;
    }

    it('dispara a automacao vencida e reagenda para o dia seguinte', async () => {
      const t = await enrolled();
      const summary = await t.service.runDue(fireAt.getTime() + 1000);

      expect(summary.processed).toBe(1);
      expect(t.published).toHaveLength(1);
      expect(t.published[0].type).toBe(AUTOMATION_RUN_REQUESTED_TOPIC);
      expect(t.published[0].tenantId).toBe(TENANT);
      // Snapshot da definicao vigente vai junto do run.
      expect(t.enqueue.mock.calls[0][1]).toMatchObject({
        automationVersion: 3,
        triggerKind: 'cron',
        dedupeKey: 'cron:2026-08-05T09:00',
      });
      expect(t.zset.get(`${TENANT}:${AUTOMATION_ID}`)).toBe(
        new Date('2026-08-06T09:00:00Z').getTime(),
      );
    });

    it('🔴 dois ticks do mesmo horario nominal geram UMA execucao', async () => {
      const t = await enrolled();
      await t.service.runDue(fireAt.getTime() + 1000);
      // Simula o mesmo disparo voltando ao indice (replica atrasada, reenroll).
      t.zset.set(`${TENANT}:${AUTOMATION_ID}`, fireAt.getTime());
      await t.service.runDue(fireAt.getTime() + 2000);

      expect(t.enqueue).toHaveBeenCalledTimes(2);
      expect(t.published).toHaveLength(1); // so o primeiro virou trabalho
    });

    it('automacao pausada/apagada sai do indice sem executar', async () => {
      const t = await enrolled({ automation: null });
      const summary = await t.service.runDue(fireAt.getTime() + 1000);

      expect(summary.processed).toBe(0);
      expect(t.published).toHaveLength(0);
      expect(t.zset.size).toBe(0);
    });

    it('sweeper atrasado nao reagenda para o passado (sem loop apertado)', async () => {
      const t = await enrolled();
      // Roda 3 dias depois do horario previsto.
      const late = new Date('2026-08-08T10:00:00Z').getTime();
      await t.service.runDue(late);
      expect(t.zset.get(`${TENANT}:${AUTOMATION_ID}`)).toBe(
        new Date('2026-08-09T09:00:00Z').getTime(),
      );
    });

    it('single-flight: com o lock tomado, nao processa', async () => {
      const t = await enrolled();
      t.kv.set('automations:schedule:lock', 'outra-replica');
      const summary = await t.service.runDue(fireAt.getTime() + 1000);
      expect(summary).toEqual({ processed: 0, skippedLock: true, runIds: [] });
    });
  });

  describe('guardrails no enfileiramento', () => {
    it('kill switch: cria o run como skipped e NAO publica trabalho', async () => {
      // O run existe mesmo bloqueado — um guardrail que dispara em silencio
      // nao e auditavel.
      const t = build({ stopped: true });
      const result = await t.service.enqueueAndPublish(TENANT, {
        automationId: AUTOMATION_ID,
        automationVersion: 1,
        spec: spec(),
        triggerKind: 'manual',
        dedupeKey: 'manual:1',
        scheduledAt: new Date(),
      });

      expect(result.published).toBe(false);
      expect(t.published).toHaveLength(0);
      expect(t.skipped[0].reason).toBe('parado pelo admin');
    });

    it('teto de execucoes por tenant por hora', async () => {
      process.env.AUTOMATION_MAX_RUNS_PER_TENANT_HOUR = '2';
      const t = build();
      for (let i = 0; i < 3; i += 1) {
        await t.service.enqueueAndPublish(TENANT, {
          automationId: AUTOMATION_ID,
          automationVersion: 1,
          spec: spec(),
          triggerKind: 'manual',
          dedupeKey: `manual:${i}`,
          scheduledAt: new Date(),
        });
      }

      expect(t.published).toHaveLength(2);
      expect(t.skipped).toHaveLength(1);
      expect(t.skipped[0].reason).toMatch(/teto de 2 execucoes/);
    });
  });
});
