import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { EventEnvelope } from '@crm-ia/shared';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApp } from '../src/app.config';
import { AppModule } from '../src/app.module';
import { Role } from '../src/authz/role';
import { AutomationRunnerService } from '../src/automations/automation-runner.service';
import { AutomationRunsService } from '../src/automations/automation-runs.service';
import { AutomationSchedulerService } from '../src/automations/automation-scheduler.service';
import { AutomationTriggerConsumer } from '../src/automations/automation-trigger.consumer';
import {
  AUTOMATION_ACTION_REQUESTED_TOPIC,
  AUTOMATION_RUN_REQUESTED_TOPIC,
} from '../src/automations/automation.events';
import { EVENT_BUS } from '../src/bus/event-bus.interface';
import { METRICS_INGESTED_TOPIC } from '../src/etl/etl-runner.service';
import { MetricsSinkService } from '../src/etl/metrics-sink.service';
import { REDIS_CLIENT } from '../src/redis/redis.module';

// Scheduler durável + executor de automações (F3-T5).
//
// Cobre os critérios de aceite do card ponta a ponta: a automação de CPL dispara
// no horário e avalia a condição corretamente; a execução sobrevive a um
// reinício (retoma pelo checkpoint); o kill switch para tudo. Mais os gatilhos
// por evento e os guardrails.
//
// O event bus é um fake que CAPTURA os envelopes (sem Redis Streams): o
// scheduler e os consumers são chamados direto com um `now`/envelope
// controlado, que é o que torna "disparou às 9h" verificável sem esperar.
// Redis de verdade é usado pelo ZSET de agendamento.
//
// Requer Postgres + Redis de pé e migrations aplicadas.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

const META = 'meta_ads';
const AD_ACCOUNT = 'act_777';
// Dia COMPLETO que a janela default (1 dia) vai avaliar quando o disparo é às
// 9h de 2026-08-05.
const DAY = new Date('2026-08-04T00:00:00Z');
const FIRE_AT = new Date('2026-08-05T09:00:00Z');

jest.setTimeout(60000);

interface CapturedEvent {
  topic: string;
  envelope: EventEnvelope<Record<string, unknown>>;
}

// CPL = spend / actions{action_type: lead} = 300 / 4 = 75.
function cplSpec(overrides: Record<string, unknown> = {}) {
  return {
    trigger: { type: 'cron', expression: '0 9 * * *' },
    source: META,
    metric: 'cpa',
    condition: {
      operator: 'gt',
      threshold: 50,
      filters: { level: 'account', action_type: 'lead' },
    },
    action: { type: 'notify', message: 'CPL alto' },
    channels: ['in_app'],
    scope: { accountId: AD_ACCOUNT },
    ...overrides,
  };
}

describe('Automations runtime (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let tenantA: string;
  let scheduler: AutomationSchedulerService;
  let runner: AutomationRunnerService;
  let runs: AutomationRunsService;
  let triggers: AutomationTriggerConsumer;
  let sink: MetricsSinkService;
  const tokenByRole = new Map<Role, string>();
  const events: CapturedEvent[] = [];

  const auth = (role: Role) => `Bearer ${tokenByRole.get(role)!}`;
  const topics = (topic: string) => events.filter((e) => e.topic === topic);

  async function cleanup(): Promise<void> {
    const owned = `(SELECT id FROM tenants WHERE slug LIKE 'run-e2e-%')`;
    await admin.query(`DELETE FROM metric_points WHERE tenant_id IN ${owned}`);
    await admin.query(`DELETE FROM automations WHERE tenant_id IN ${owned}`);
    await admin.query(
      `DELETE FROM automation_kill_switch WHERE tenant_id IN ${owned}`,
    );
    await admin.query(`DELETE FROM memberships WHERE tenant_id IN ${owned}`);
    await admin.query(`DELETE FROM users WHERE email LIKE 'run-e2e-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'run-e2e-%'`);
  }

  async function tokenFor(tenantId: string, role: Role): Promise<string> {
    const email = `run-e2e-${role}-${randomUUID()}@example.com`;
    await request(app.getHttpServer())
      .post('/auth/signup')
      .send({ tenantId, email, password: PASSWORD, name: `User ${role}` })
      .expect(201);
    await admin.query(
      `UPDATE memberships SET role_id = (SELECT id FROM roles WHERE slug = $1)
       WHERE tenant_id = $2 AND user_id = (SELECT id FROM users WHERE email = $3)`,
      [role, tenantId, email],
    );
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ tenantId, email, password: PASSWORD })
      .expect(200);
    return (res.body as { accessToken: string }).accessToken;
  }

  // Dia com R$ 300 de investimento e 4 leads => CPL de 75.
  async function seedDay(spend: number, leads: number): Promise<void> {
    await sink.upsert(
      tenantA,
      { source: META, accountId: AD_ACCOUNT, granularity: 'day' },
      [
        {
          metric: 'spend',
          value: spend,
          ts: DAY,
          dimensions: { level: 'account' },
        },
        {
          metric: 'actions',
          value: leads,
          ts: DAY,
          dimensions: { level: 'account', action_type: 'lead' },
        },
      ],
    );
  }

  async function createActive(spec: Record<string, unknown>): Promise<string> {
    const created = await request(app.getHttpServer())
      .post('/automations')
      .set('Authorization', auth(Role.OPERATOR))
      .send({ name: `auto-${randomUUID()}`, spec })
      .expect(201);
    const id = (created.body as { id: string }).id;
    await request(app.getHttpServer())
      .post(`/automations/${id}/status`)
      .set('Authorization', auth(Role.MANAGER))
      .send({ status: 'active' })
      .expect(200);
    return id;
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();
    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES ('Runtime A', 'run-e2e-a') RETURNING id`,
    );
    tenantA = seeded.rows[0].id;

    const fakeBus = {
      publish: (topic: string, envelope: EventEnvelope<unknown>) => {
        events.push({
          topic,
          envelope: envelope as EventEnvelope<Record<string, unknown>>,
        });
        return Promise.resolve();
      },
      subscribe: () => Promise.resolve({ stop: () => Promise.resolve() }),
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(EVENT_BUS)
      .useValue(fakeBus)
      .compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();

    scheduler = app.get(AutomationSchedulerService);
    runner = app.get(AutomationRunnerService);
    runs = app.get(AutomationRunsService);
    triggers = app.get(AutomationTriggerConsumer);
    sink = app.get(MetricsSinkService);

    for (const role of [Role.USER, Role.OPERATOR, Role.MANAGER, Role.ADMIN]) {
      tokenByRole.set(role, await tokenFor(tenantA, role));
    }
    await seedDay(300, 4);
  });

  // Cada teste cria a sua automação. Zerar entre eles é o que mantém os asserts
  // sobre "quantos runs saíram" verdadeiros: uma automação de gatilho por evento
  // que sobrevivesse ao teste anterior também acordaria com o evento seguinte.
  afterEach(async () => {
    events.length = 0;
    await admin.query(`DELETE FROM automations WHERE tenant_id = $1`, [
      tenantA,
    ]);
    await admin.query(
      `DELETE FROM automation_kill_switch WHERE tenant_id = $1`,
      [tenantA],
    );
  });

  // O contador do teto é por hora e acumula entre testes; cada teste que
  // depende dele começa do zero.
  async function resetRunQuota(): Promise<void> {
    await app
      .get<{ del: (key: string) => Promise<number> }>(REDIS_CLIENT)
      .del(
        `automations:runs:${tenantA}:${new Date().toISOString().slice(0, 13)}`,
      );
  }

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await app.close();
  });

  describe('disparo por cron', () => {
    it('🔴 CPL dispara no horario e avalia a condicao com o numero certo', async () => {
      const id = await createActive(cplSpec());
      await scheduler.enroll(
        tenantA,
        id,
        cplSpec() as never,
        new Date('2026-08-05T08:00:00Z'),
      );
      // Nada acontece antes da hora.
      expect(
        (await scheduler.runDue(new Date('2026-08-05T08:30:00Z').getTime()))
          .processed,
      ).toBe(0);

      const summary = await scheduler.runDue(FIRE_AT.getTime() + 1000);
      expect(summary.processed).toBe(1);
      const requested = topics(AUTOMATION_RUN_REQUESTED_TOPIC);
      expect(requested).toHaveLength(1);
      expect(requested[0].envelope.tenantId).toBe(tenantA);

      const runId = requested[0].envelope.payload.runId as string;
      const outcome = await runner.run(tenantA, runId);

      // 300 / 4 = 75, acima do limiar de 50.
      expect(outcome).toEqual({
        status: 'succeeded',
        conditionMet: true,
        observedValue: 75,
      });
      const stored = await runs.findOne(tenantA, runId);
      expect(stored.status).toBe('succeeded');
      expect(stored.observedValue).toBe(75);
      expect(stored.triggerKind).toBe('cron');
      expect(stored.dedupeKey).toBe('cron:2026-08-05T09:00');

      // 🔒 A acao vira EVENTO (seam da F3-T6): nada externo acontece aqui.
      expect(topics(AUTOMATION_ACTION_REQUESTED_TOPIC)).toHaveLength(1);
    });

    it('condicao nao satisfeita: execucao concluida como skipped, sem acao', async () => {
      const id = await createActive(
        cplSpec({
          condition: {
            operator: 'gt',
            threshold: 100,
            filters: { level: 'account', action_type: 'lead' },
          },
        }),
      );
      await scheduler.enroll(
        tenantA,
        id,
        cplSpec({
          condition: {
            operator: 'gt',
            threshold: 100,
            filters: { level: 'account', action_type: 'lead' },
          },
        }) as never,
        new Date('2026-08-05T08:00:00Z'),
      );
      await scheduler.runDue(FIRE_AT.getTime() + 1000);
      const runId = topics(AUTOMATION_RUN_REQUESTED_TOPIC)[0].envelope.payload
        .runId as string;

      const outcome = await runner.run(tenantA, runId);

      expect(outcome.status).toBe('skipped');
      expect(topics(AUTOMATION_ACTION_REQUESTED_TOPIC)).toHaveLength(0);
      const stored = await runs.findOne(tenantA, runId);
      expect(stored.status).toBe('skipped');
      expect(stored.observedValue).toBe(75);
    });

    it('o mesmo horario nominal nao gera duas execucoes', async () => {
      const id = await createActive(cplSpec());
      await scheduler.enroll(
        tenantA,
        id,
        cplSpec() as never,
        new Date('2026-08-05T08:00:00Z'),
      );
      await scheduler.runDue(FIRE_AT.getTime() + 1000);
      // Reinsere o mesmo disparo no indice (replica atrasada / reenroll).
      await scheduler.enroll(
        tenantA,
        id,
        cplSpec() as never,
        new Date('2026-08-05T08:00:00Z'),
      );
      await scheduler.runDue(FIRE_AT.getTime() + 2000);

      expect(topics(AUTOMATION_RUN_REQUESTED_TOPIC)).toHaveLength(1);
    });
  });

  describe('disparo por evento', () => {
    function ingested(source: string): EventEnvelope<Record<string, unknown>> {
      return {
        eventId: randomUUID(),
        type: METRICS_INGESTED_TOPIC,
        tenantId: tenantA,
        occurredAt: FIRE_AT.toISOString(),
        payload: {
          jobId: randomUUID(),
          source,
          accountId: AD_ACCOUNT,
          pointsIngested: 2,
        },
      };
    }

    it('ingestao da fonte observada enfileira e avalia a automacao', async () => {
      await createActive(
        cplSpec({
          trigger: { type: 'event', eventType: METRICS_INGESTED_TOPIC },
        }),
      );

      await triggers.handle(METRICS_INGESTED_TOPIC, ingested(META));

      const requested = topics(AUTOMATION_RUN_REQUESTED_TOPIC);
      expect(requested).toHaveLength(1);
      const runId = requested[0].envelope.payload.runId as string;
      expect((await runs.findOne(tenantA, runId)).triggerKind).toBe('event');

      expect((await runner.run(tenantA, runId)).status).toBe('succeeded');
    });

    it('ingestao de OUTRA fonte nao acorda a automacao', async () => {
      await createActive(
        cplSpec({
          trigger: { type: 'event', eventType: METRICS_INGESTED_TOPIC },
        }),
      );

      await triggers.handle(METRICS_INGESTED_TOPIC, ingested('gsc'));

      expect(topics(AUTOMATION_RUN_REQUESTED_TOPIC)).toHaveLength(0);
    });

    it('redelivery do MESMO evento nao gera segunda execucao', async () => {
      await createActive(
        cplSpec({
          trigger: { type: 'event', eventType: METRICS_INGESTED_TOPIC },
        }),
      );
      const envelope = ingested(META);

      await triggers.handle(METRICS_INGESTED_TOPIC, envelope);
      await triggers.handle(METRICS_INGESTED_TOPIC, envelope);

      expect(topics(AUTOMATION_RUN_REQUESTED_TOPIC)).toHaveLength(1);
    });
  });

  describe('durabilidade', () => {
    it('🔴 execucao interrompida retoma do checkpoint (sem reler a metrica)', async () => {
      const id = await createActive(cplSpec());
      const { run } = await runs.enqueue(tenantA, {
        automationId: id,
        automationVersion: 1,
        spec: cplSpec() as never,
        triggerKind: 'manual',
        dedupeKey: `manual:${randomUUID()}`,
        scheduledAt: FIRE_AT,
      });

      // Simula o processo caindo DEPOIS de avaliar: o checkpoint está gravado,
      // o run ficou `running` e a ação nunca aconteceu.
      await runs.markRunning(tenantA, run.id);
      await runs.saveCheckpoint(tenantA, run.id, {
        stage: 'evaluated',
        observedValue: 75,
        conditionMet: true,
        window: {
          from: '2026-08-04T00:00:00.000Z',
          to: '2026-08-05T00:00:00.000Z',
        },
      });
      // Apaga a série: se a retomada relesse a métrica, o valor viria nulo e a
      // execução viraria `skipped`. Concluir com 75 prova que ela retomou.
      await admin.query(`DELETE FROM metric_points WHERE tenant_id = $1`, [
        tenantA,
      ]);

      try {
        const outcome = await runner.run(tenantA, run.id);
        expect(outcome).toEqual({
          status: 'succeeded',
          conditionMet: true,
          observedValue: 75,
        });
        expect(topics(AUTOMATION_ACTION_REQUESTED_TOPIC)).toHaveLength(1);
      } finally {
        await seedDay(300, 4);
      }
    });

    it('acao ja despachada nao e repetida na retomada', async () => {
      const id = await createActive(cplSpec());
      const { run } = await runs.enqueue(tenantA, {
        automationId: id,
        automationVersion: 1,
        spec: cplSpec() as never,
        triggerKind: 'manual',
        dedupeKey: `manual:${randomUUID()}`,
        scheduledAt: FIRE_AT,
      });
      await runs.markRunning(tenantA, run.id);
      await runs.saveCheckpoint(tenantA, run.id, {
        stage: 'acted',
        observedValue: 75,
        conditionMet: true,
        window: {
          from: '2026-08-04T00:00:00.000Z',
          to: '2026-08-05T00:00:00.000Z',
        },
      });

      expect((await runner.run(tenantA, run.id)).status).toBe('succeeded');
      expect(topics(AUTOMATION_ACTION_REQUESTED_TOPIC)).toHaveLength(0);
    });
  });

  describe('kill switch', () => {
    it('🔴 para TUDO: nada e enfileirado e nada e executado', async () => {
      const id = await createActive(cplSpec());
      await request(app.getHttpServer())
        .put('/automations/kill-switch')
        .set('Authorization', auth(Role.ADMIN))
        .send({ stopped: true, reason: 'incidente 42' })
        .expect(200);

      await scheduler.enroll(
        tenantA,
        id,
        cplSpec() as never,
        new Date('2026-08-05T08:00:00Z'),
      );
      const summary = await scheduler.runDue(FIRE_AT.getTime() + 1000);

      // O run EXISTE (auditável) mas nasce bloqueado e nada vira trabalho.
      expect(summary.processed).toBe(0);
      expect(topics(AUTOMATION_RUN_REQUESTED_TOPIC)).toHaveLength(0);
      const ledger = await runs.list(tenantA, id);
      expect(ledger[0].status).toBe('skipped');
      expect(ledger[0].skipReason).toBe('incidente 42');

      // E um run que já estava na fila também para.
      const pending = await runs.enqueue(tenantA, {
        automationId: id,
        automationVersion: 1,
        spec: cplSpec() as never,
        triggerKind: 'manual',
        dedupeKey: `manual:${randomUUID()}`,
        scheduledAt: FIRE_AT,
      });
      const outcome = await runner.run(tenantA, pending.run.id);
      expect(outcome).toEqual({ status: 'skipped', reason: 'incidente 42' });
      expect(topics(AUTOMATION_ACTION_REQUESTED_TOPIC)).toHaveLength(0);
    });

    it('volta a funcionar quando o switch e liberado', async () => {
      const id = await createActive(cplSpec());
      await request(app.getHttpServer())
        .put('/automations/kill-switch')
        .set('Authorization', auth(Role.ADMIN))
        .send({ stopped: true })
        .expect(200);
      await request(app.getHttpServer())
        .put('/automations/kill-switch')
        .set('Authorization', auth(Role.ADMIN))
        .send({ stopped: false })
        .expect(200);

      const state = await request(app.getHttpServer())
        .get('/automations/kill-switch')
        .set('Authorization', auth(Role.OPERATOR))
        .expect(200);
      expect((state.body as { tenantStopped: boolean }).tenantStopped).toBe(
        false,
      );

      const res = await request(app.getHttpServer())
        .post(`/automations/${id}/run`)
        .set('Authorization', auth(Role.MANAGER))
        .expect(202);
      expect((res.body as { queued: boolean }).queued).toBe(true);
    });

    it('ligar/desligar e privilegio de ADMIN', async () => {
      await request(app.getHttpServer())
        .put('/automations/kill-switch')
        .set('Authorization', auth(Role.MANAGER))
        .send({ stopped: true })
        .expect(403);
    });
  });

  describe('guardrails e RBAC do disparo', () => {
    it('teto de execucoes por tenant por hora barra o excedente', async () => {
      const previous = process.env.AUTOMATION_MAX_RUNS_PER_TENANT_HOUR;
      process.env.AUTOMATION_MAX_RUNS_PER_TENANT_HOUR = '1';
      const id = await createActive(cplSpec());
      await resetRunQuota();
      try {
        const first = await request(app.getHttpServer())
          .post(`/automations/${id}/run`)
          .set('Authorization', auth(Role.MANAGER))
          .expect(202);
        const second = await request(app.getHttpServer())
          .post(`/automations/${id}/run`)
          .set('Authorization', auth(Role.MANAGER))
          .expect(202);

        expect((first.body as { queued: boolean }).queued).toBe(true);
        const blocked = second.body as { queued: boolean; reason: string };
        expect(blocked.queued).toBe(false);
        expect(blocked.reason).toMatch(/teto de 1 execucoes/);
      } finally {
        if (previous === undefined) {
          delete process.env.AUTOMATION_MAX_RUNS_PER_TENANT_HOUR;
        } else {
          process.env.AUTOMATION_MAX_RUNS_PER_TENANT_HOUR = previous;
        }
        await resetRunQuota();
      }
    });

    it('disparo manual e de GESTOR (mesmo papel que ativa)', async () => {
      const id = await createActive(cplSpec());
      await request(app.getHttpServer())
        .post(`/automations/${id}/run`)
        .set('Authorization', auth(Role.OPERATOR))
        .expect(403);
    });

    it('rascunho nao pode ser disparado: ativar continua sendo o portao', async () => {
      const created = await request(app.getHttpServer())
        .post('/automations')
        .set('Authorization', auth(Role.OPERATOR))
        .send({ name: `draft-${randomUUID()}`, spec: cplSpec() })
        .expect(201);
      await request(app.getHttpServer())
        .post(`/automations/${(created.body as { id: string }).id}/run`)
        .set('Authorization', auth(Role.MANAGER))
        .expect(409);
    });

    it('🔴 ativar recusa spec que a camada semantica nao consegue planejar', async () => {
      // CPL sem `action_type` fixado: passa na validação de forma (F3-T3) mas
      // falharia em TODA execução. O gestor descobre AGORA, não pelo ledger.
      const created = await request(app.getHttpServer())
        .post('/automations')
        .set('Authorization', auth(Role.OPERATOR))
        .send({
          name: `sem-action-type-${randomUUID()}`,
          spec: cplSpec({
            condition: {
              operator: 'gt',
              threshold: 50,
              filters: { level: 'account' },
            },
          }),
        })
        .expect(201);

      const res = await request(app.getHttpServer())
        .post(`/automations/${(created.body as { id: string }).id}/status`)
        .set('Authorization', auth(Role.MANAGER))
        .send({ status: 'active' })
        .expect(400);
      expect((res.body as { errors: string[] }).errors.join(' ')).toContain(
        'action_type',
      );
    });

    it('o ledger de execucoes e visivel para o operador', async () => {
      const id = await createActive(cplSpec());
      await request(app.getHttpServer())
        .post(`/automations/${id}/run`)
        .set('Authorization', auth(Role.MANAGER))
        .expect(202);

      const res = await request(app.getHttpServer())
        .get(`/automations/${id}/runs`)
        .set('Authorization', auth(Role.OPERATOR))
        .expect(200);
      expect((res.body as unknown[]).length).toBeGreaterThan(0);
    });
  });
});
