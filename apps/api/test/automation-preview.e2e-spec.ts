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
import { AutomationActionExecutor } from '../src/automations/automation-action.executor';
import { AutomationRunnerService } from '../src/automations/automation-runner.service';
import { AutomationSchedulerService } from '../src/automations/automation-scheduler.service';
import { AUTOMATION_ACTION_REQUESTED_TOPIC } from '../src/automations/automation.events';
import {
  AutomationPreviewService,
  type AutomationPreview,
} from '../src/automations/automation-preview.service';
import { EVENT_BUS } from '../src/bus/event-bus.interface';
import { MetricsSinkService } from '../src/etl/metrics-sink.service';
import {
  EMAIL_SENDER,
  type EmailMessage,
} from '../src/notifications/email-sender';

// Sandbox / preview de automações (F3-T7).
//
// 🔒 Dois testes carregam o card. O de PARIDADE roda a mesma spec pelo executor
// real e pelo preview e compara número, janela e texto — se divergirem, o
// preview estaria mostrando uma automação que não é a que roda. O de PROVA
// NEGATIVA pré-visualiza sobre dados que DISPARARIAM e verifica que nada saiu:
// nenhum evento no bus, nenhuma execução, nenhuma ação, nenhuma notificação,
// nenhum e-mail, nenhum card.
//
// Requer Postgres + Redis de pé e migrations aplicadas.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

const META = 'meta_ads';
const AD_ACCOUNT = 'act_555';

// 🔴 As datas são RELATIVAS ao dia de hoje, não fixas: o endpoint simula a
// janela a partir do relógio real, e uma data chumbada faria a suite passar
// hoje e falhar amanhã.
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date();
/** Meia-noite UTC de `offset` dias atrás. */
const midnight = (offset: number): Date =>
  new Date(Math.floor(NOW.getTime() / DAY_MS) * DAY_MS + offset * DAY_MS);

// O disparo das 9h de ONTEM avalia o dia COMPLETO de anteontem — que é o dia
// com CPL 75. É o instante que os dois caminhos (executor e sandbox) avaliam.
const FIRE_AT = new Date(midnight(-1).getTime() + 9 * 60 * 60 * 1000);

jest.setTimeout(60000);

interface CapturedEvent {
  topic: string;
  envelope: EventEnvelope<Record<string, unknown>>;
}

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
    channels: ['in_app', 'email'],
    scope: { accountId: AD_ACCOUNT },
    ...overrides,
  };
}

describe('Automation preview / sandbox (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let tenantA: string;
  let tenantB: string;
  let executor: AutomationActionExecutor;
  let runner: AutomationRunnerService;
  let scheduler: AutomationSchedulerService;
  let sink: MetricsSinkService;
  let previews: AutomationPreviewService;
  const tokenByRole = new Map<Role, string>();
  const events: CapturedEvent[] = [];
  const emails: EmailMessage[] = [];
  let tokenB: string;

  const auth = (role: Role) => `Bearer ${tokenByRole.get(role)!}`;
  const http = () => request(app.getHttpServer());

  async function cleanup(): Promise<void> {
    const owned = `(SELECT id FROM tenants WHERE slug LIKE 'prev-e2e-%')`;
    await admin.query(`DELETE FROM metric_points WHERE tenant_id IN ${owned}`);
    await admin.query(`DELETE FROM notifications WHERE tenant_id IN ${owned}`);
    await admin.query(`DELETE FROM automations WHERE tenant_id IN ${owned}`);
    await admin.query(
      `DELETE FROM automation_action_policies WHERE tenant_id IN ${owned}`,
    );
    await admin.query(`DELETE FROM cards WHERE tenant_id IN ${owned}`);
    await admin.query(`DELETE FROM board_columns WHERE tenant_id IN ${owned}`);
    await admin.query(`DELETE FROM boards WHERE tenant_id IN ${owned}`);
    await admin.query(`DELETE FROM memberships WHERE tenant_id IN ${owned}`);
    await admin.query(`DELETE FROM users WHERE email LIKE 'prev-e2e-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'prev-e2e-%'`);
  }

  async function tokenFor(tenantId: string, role: Role): Promise<string> {
    const email = `prev-e2e-${role}-${randomUUID()}@example.com`;
    await http()
      .post('/auth/signup')
      .send({ tenantId, email, password: PASSWORD, name: `User ${role}` })
      .expect(201);
    await admin.query(
      `UPDATE memberships SET role_id = (SELECT id FROM roles WHERE slug = $1)
       WHERE tenant_id = $2 AND user_id = (SELECT id FROM users WHERE email = $3)`,
      [role, tenantId, email],
    );
    const res = await http()
      .post('/auth/login')
      .send({ tenantId, email, password: PASSWORD })
      .expect(200);
    return (res.body as { accessToken: string }).accessToken;
  }

  /** Dia com investimento e leads => CPL = spend / leads. */
  async function seedDay(
    day: Date,
    spend: number,
    leads: number,
  ): Promise<void> {
    await sink.upsert(
      tenantA,
      { source: META, accountId: AD_ACCOUNT, granularity: 'day' },
      [
        {
          metric: 'spend',
          value: spend,
          ts: day,
          dimensions: { level: 'account' },
        },
        {
          metric: 'actions',
          value: leads,
          ts: day,
          dimensions: { level: 'account', action_type: 'lead' },
        },
      ],
    );
  }

  /** Instante do disparo das 9h de `offset` dias atrás, como o preview reporta. */
  const fireAt = (offset: number): string =>
    new Date(midnight(offset).getTime() + 9 * 60 * 60 * 1000).toISOString();

  async function createDraft(spec: Record<string, unknown>): Promise<string> {
    const created = await http()
      .post('/automations')
      .set('Authorization', auth(Role.OPERATOR))
      .send({ name: `CPL alto ${randomUUID().slice(0, 6)}`, spec })
      .expect(201);
    return (created.body as { id: string }).id;
  }

  async function activate(id: string): Promise<void> {
    await http()
      .post(`/automations/${id}/status`)
      .set('Authorization', auth(Role.MANAGER))
      .send({ status: 'active' })
      .expect(200);
  }

  function previewSpec(
    spec: Record<string, unknown>,
    days: number,
  ): Promise<{ body: AutomationPreview }> {
    return http()
      .post('/automations/preview')
      .set('Authorization', auth(Role.OPERATOR))
      .send({ spec, days })
      .expect(200);
  }

  async function counts(): Promise<Record<string, number>> {
    const one = async (table: string): Promise<number> => {
      const res = await admin.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ${table} WHERE tenant_id = $1`,
        [tenantA],
      );
      return Number(res.rows[0].n);
    };
    return {
      runs: await one('automation_runs'),
      actions: await one('automation_actions'),
      notifications: await one('notifications'),
      cards: await one('cards'),
    };
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();
    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES ('Preview A', 'prev-e2e-a'),
                                              ('Preview B', 'prev-e2e-b')
       RETURNING id`,
    );
    tenantA = seeded.rows[0].id;
    tenantB = seeded.rows[1].id;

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
    const fakeEmail = {
      send: (message: EmailMessage) => {
        emails.push(message);
        return Promise.resolve({ delivered: true, detail: 'fake' });
      },
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(EVENT_BUS)
      .useValue(fakeBus)
      .overrideProvider(EMAIL_SENDER)
      .useValue(fakeEmail)
      .compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();

    scheduler = app.get(AutomationSchedulerService);
    runner = app.get(AutomationRunnerService);
    executor = app.get(AutomationActionExecutor);
    sink = app.get(MetricsSinkService);
    previews = app.get(AutomationPreviewService);

    for (const role of [Role.USER, Role.OPERATOR, Role.MANAGER, Role.ADMIN]) {
      tokenByRole.set(role, await tokenFor(tenantA, role));
    }
    tokenB = await tokenFor(tenantB, Role.OPERATOR);

    // Histórico: anteontem com CPL 75 (dispara), o dia anterior com CPL 20
    // (não dispara) e os anteriores sem dado nenhum (ausência não é zero).
    await seedDay(midnight(-2), 300, 4);
    await seedDay(midnight(-3), 100, 5);
  });

  afterEach(async () => {
    events.length = 0;
    emails.length = 0;
    await admin.query(`DELETE FROM automations WHERE tenant_id = $1`, [
      tenantA,
    ]);
    await admin.query(
      `DELETE FROM automation_action_policies WHERE tenant_id = $1`,
      [tenantA],
    );
  });

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await app.close();
  });

  // --- O critério de aceite central ----------------------------------------

  it('🔴 PARIDADE: o preview devolve o mesmo numero, janela e texto que o executor real', async () => {
    const spec = cplSpec();
    const id = await createDraft(spec);
    await activate(id);

    // 1) Caminho REAL: agenda → dispara → executa → registra a ação (que fica
    //    pendente, porque o default de HITL é `approve`).
    await scheduler.enroll(
      tenantA,
      id,
      spec as never,
      new Date(FIRE_AT.getTime() - 60 * 60 * 1000),
    );
    await scheduler.runDue(FIRE_AT.getTime() + 1000);
    const runId = events.find((e) => e.topic === 'automation.run.requested')!
      .envelope.payload.runId as string;
    await runner.run(tenantA, runId);
    const requested = events.find(
      (e) => e.topic === AUTOMATION_ACTION_REQUESTED_TOPIC,
    );
    const action = await executor.handleRequest(
      tenantA,
      requested!.envelope.payload.runId as string,
    );
    const executed = action.payload as {
      summary: string;
      observedValue: number;
      window: { from: string; to: string };
    };

    // 2) Caminho SANDBOX: a mesma spec, na janela que contém aquele disparo.
    const preview = await previews.preview(tenantA, { spec, days: 4 });

    const simulated = preview.timeline.find(
      (entry) => entry.scheduledAt === FIRE_AT.toISOString(),
    );
    expect(simulated).toBeDefined();

    // 300 / 4 = 75 pelos dois caminhos. Se um dia divergirem, é porque alguém
    // duplicou a lógica em vez de compartilhá-la.
    expect(simulated!.observedValue).toBe(75);
    expect(simulated!.observedValue).toBe(executed.observedValue);
    expect(simulated!.window).toEqual(executed.window);
    expect(simulated!.summary).toBe(executed.summary);
    expect(simulated!.outcome).toBe('would_act');
    expect(simulated!.conditionMet).toBe(true);
  });

  it('🔒 PROVA NEGATIVA: pre-visualizar dados que DISPARARIAM nao produz efeito nenhum', async () => {
    const before = await counts();
    events.length = 0;

    const { body } = await previewSpec(cplSpec(), 4);

    // A condição bateu de verdade — não é um preview vazio que "não fez nada"
    // porque não havia o que fazer.
    expect(body.summary.actions).toBeGreaterThan(0);
    expect(body.summary.dispositions.pending).toBeGreaterThan(0);

    // E mesmo assim: nada saiu, nada foi gravado.
    expect(events).toHaveLength(0);
    expect(emails).toHaveLength(0);
    expect(await counts()).toEqual(before);
  });

  // --- A linha do tempo bate com o histórico -------------------------------

  it('a linha do tempo reflete os dados dia a dia (e ausencia nunca vira zero)', async () => {
    const { body } = await previewSpec(cplSpec(), 4);

    expect(body.window).toEqual({
      from: midnight(-4).toISOString(),
      to: midnight(0).toISOString(),
      days: 4,
    });
    const byFire = new Map(
      body.timeline.map((entry) => [entry.scheduledAt, entry]),
    );

    // O disparo das 9h de D-4 avalia o dia D-5: sem dado nenhum.
    expect(byFire.get(fireAt(-4))).toMatchObject({
      observedValue: null,
      outcome: 'skipped',
      reason: 'sem dado na janela avaliada (ausencia nao e zero)',
    });
    // D-2 09h avalia o dia D-3: CPL 100/5 = 20, abaixo de 50.
    expect(byFire.get(fireAt(-2))).toMatchObject({
      observedValue: 20,
      outcome: 'skipped',
      reason: 'condicao nao satisfeita',
    });
    // D-1 09h avalia o dia D-2: CPL 300/4 = 75, acima de 50.
    expect(byFire.get(fireAt(-1))).toMatchObject({
      observedValue: 75,
      outcome: 'would_act',
      reason: null,
    });

    expect(body.summary).toMatchObject({
      triggers: 4,
      conditionMet: 1,
      actions: 1,
      estimatedCostUsd: 0,
    });
    expect(body.summary.skipped).toEqual({
      'sem dado na janela avaliada (ausencia nao e zero)': 2,
      'condicao nao satisfeita': 1,
    });
  });

  it('o preview diz o degrau de HITL vigente — e ele acompanha a politica', async () => {
    const semPolitica = await previewSpec(cplSpec(), 4);
    expect(semPolitica.body.policy.level).toBe('approve');
    expect(semPolitica.body.timeline.find((e) => e.action)?.action).toEqual({
      type: 'notify',
      disposition: 'pending',
    });

    // Concedida autonomia, o MESMO histórico passa a mostrar "teria executado"
    // — que é a informação que decide se vale conceder.
    await http()
      .put('/automations/action-policies/notify')
      .set('Authorization', auth(Role.ADMIN))
      .send({ level: 'autonomous' })
      .expect(200);

    const comAutonomia = await previewSpec(cplSpec(), 4);
    expect(comAutonomia.body.policy.level).toBe('autonomous');
    expect(comAutonomia.body.summary.dispositions.executed).toBe(1);
    expect(comAutonomia.body.summary.dispositions.pending).toBe(0);
    // 🔒 E continua sendo um dry-run: nada executou de verdade.
    expect(emails).toHaveLength(0);
  });

  // --- Preview de automação salva ------------------------------------------

  it('pre-visualiza uma automacao SALVA antes de ativar (o caso do card)', async () => {
    const id = await createDraft(cplSpec());
    const res = await http()
      .post(`/automations/${id}/preview`)
      .set('Authorization', auth(Role.OPERATOR))
      .send({ days: 4 })
      .expect(200);

    const body = res.body as AutomationPreview;
    expect(body.summary.actions).toBe(1);
    // Rascunho: pré-visualizar não exige (nem provoca) ativação.
    const found = await admin.query<{ status: string }>(
      `SELECT status FROM automations WHERE id = $1`,
      [id],
    );
    expect(found.rows[0].status).toBe('draft');
  });

  it('🔒 automacao de OUTRO tenant e 404, nunca um preview com dado alheio', async () => {
    const id = await createDraft(cplSpec());
    await http()
      .post(`/automations/${id}/preview`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ days: 4 })
      .expect(404);
  });

  // --- Fronteira -----------------------------------------------------------

  it('exige papel de Operador (usuario comum nao pre-visualiza)', async () => {
    await http()
      .post('/automations/preview')
      .set('Authorization', auth(Role.USER))
      .send({ spec: cplSpec() })
      .expect(403);
  });

  it('spec nao executavel volta 400 com a mensagem que ensina a corrigir', async () => {
    const res = await http()
      .post('/automations/preview')
      .set('Authorization', auth(Role.OPERATOR))
      .send({
        // `cpa` sem action_type/level fixados (regra da F2-T7).
        spec: cplSpec({ condition: { operator: 'gt', threshold: 50 } }),
      })
      .expect(400);

    const body = res.body as { errors: string[] };
    expect(body.errors.join(' ')).toMatch(/action_type/);
  });

  it('spec invalida volta 400 com a lista de erros (mesma do create)', async () => {
    await http()
      .post('/automations/preview')
      .set('Authorization', auth(Role.OPERATOR))
      .send({ spec: { trigger: { type: 'cron' } } })
      .expect(400);
  });

  it('sem token, nao pre-visualiza', async () => {
    await http()
      .post('/automations/preview')
      .send({ spec: cplSpec() })
      .expect(401);
  });
});
