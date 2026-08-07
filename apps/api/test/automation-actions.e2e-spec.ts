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
import { EVENT_BUS } from '../src/bus/event-bus.interface';
import { MetricsSinkService } from '../src/etl/metrics-sink.service';
import {
  EMAIL_SENDER,
  type EmailMessage,
} from '../src/notifications/email-sender';

// Ações, human-in-the-loop por risco e notificações (F3-T6).
//
// 🔒 Este arquivo é a prova de que nada roda autônomo indevidamente. A cada
// caminho corresponde uma prova NEGATIVA: quando o nível exige aprovação, o
// teste verifica que a notificação de alerta NÃO existe e o card NÃO foi criado
// antes do clique.
//
// A cadeia é a real: métrica semeada → runner (F3-T5) avalia → publica
// `automation.action.requested` → executor da F3-T6 consome. O bus é um fake
// que captura (sem Redis Streams) e o sender de e-mail é um fake que registra.
//
// Requer Postgres + Redis de pé e migrations aplicadas.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

const META = 'meta_ads';
const AD_ACCOUNT = 'act_909';
const DAY = new Date('2026-08-04T00:00:00Z');
const FIRE_AT = new Date('2026-08-05T09:00:00Z');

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

describe('Automation actions + HITL (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let tenantA: string;
  let executor: AutomationActionExecutor;
  let runner: AutomationRunnerService;
  let scheduler: AutomationSchedulerService;
  let sink: MetricsSinkService;
  const tokenByRole = new Map<Role, string>();
  const userIdByRole = new Map<Role, string>();
  const events: CapturedEvent[] = [];
  const emails: EmailMessage[] = [];

  const auth = (role: Role) => `Bearer ${tokenByRole.get(role)!}`;
  const http = () => request(app.getHttpServer());

  async function cleanup(): Promise<void> {
    const owned = `(SELECT id FROM tenants WHERE slug LIKE 'act-e2e-%')`;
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
    await admin.query(`DELETE FROM users WHERE email LIKE 'act-e2e-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'act-e2e-%'`);
  }

  async function tokenFor(tenantId: string, role: Role): Promise<string> {
    const email = `act-e2e-${role}-${randomUUID()}@example.com`;
    await http()
      .post('/auth/signup')
      .send({ tenantId, email, password: PASSWORD, name: `User ${role}` })
      .expect(201);
    await admin.query(
      `UPDATE memberships SET role_id = (SELECT id FROM roles WHERE slug = $1)
       WHERE tenant_id = $2 AND user_id = (SELECT id FROM users WHERE email = $3)`,
      [role, tenantId, email],
    );
    const found = await admin.query<{ id: string }>(
      `SELECT id FROM users WHERE email = $1`,
      [email],
    );
    userIdByRole.set(role, found.rows[0].id);
    const res = await http()
      .post('/auth/login')
      .send({ tenantId, email, password: PASSWORD })
      .expect(200);
    return (res.body as { accessToken: string }).accessToken;
  }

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
    const created = await http()
      .post('/automations')
      .set('Authorization', auth(Role.OPERATOR))
      .send({ name: `CPL alto ${randomUUID().slice(0, 6)}`, spec })
      .expect(201);
    const id = (created.body as { id: string }).id;
    await http()
      .post(`/automations/${id}/status`)
      .set('Authorization', auth(Role.MANAGER))
      .send({ status: 'active' })
      .expect(200);
    return id;
  }

  // Roda a cadeia inteira: agenda → dispara → executa → despacha o pedido de
  // ação para o executor da F3-T6. Devolve a ação registrada.
  async function fire(automationId: string, spec: Record<string, unknown>) {
    await scheduler.enroll(
      tenantA,
      automationId,
      spec as never,
      new Date('2026-08-05T08:00:00Z'),
    );
    await scheduler.runDue(FIRE_AT.getTime() + 1000);
    const runId = events.find((e) => e.topic === 'automation.run.requested')!
      .envelope.payload.runId as string;
    await runner.run(tenantA, runId);

    const requested = events.find(
      (e) => e.topic === AUTOMATION_ACTION_REQUESTED_TOPIC,
    );
    expect(requested).toBeDefined();
    return executor.handleRequest(
      tenantA,
      requested!.envelope.payload.runId as string,
    );
  }

  function setPolicy(
    actionType: string,
    level: string,
    minApproverRole?: string,
  ) {
    return http()
      .put(`/automations/action-policies/${actionType}`)
      .set('Authorization', auth(Role.ADMIN))
      .send({ level, minApproverRole });
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();
    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES ('Actions A', 'act-e2e-a') RETURNING id`,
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

    executor = app.get(AutomationActionExecutor);
    runner = app.get(AutomationRunnerService);
    scheduler = app.get(AutomationSchedulerService);
    sink = app.get(MetricsSinkService);

    for (const role of [Role.USER, Role.OPERATOR, Role.MANAGER, Role.ADMIN]) {
      tokenByRole.set(role, await tokenFor(tenantA, role));
    }
    await seedDay(300, 4); // CPL = 75, acima do limiar de 50
  });

  afterEach(async () => {
    events.length = 0;
    emails.length = 0;
    await admin.query(`DELETE FROM automations WHERE tenant_id = $1`, [
      tenantA,
    ]);
    await admin.query(`DELETE FROM notifications WHERE tenant_id = $1`, [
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

  async function inbox(role: Role) {
    const res = await http()
      .get('/notifications')
      .set('Authorization', auth(role))
      .expect(200);
    return res.body as { kind: string; title: string; body: string }[];
  }

  describe('nivel default: aprovacao de 1 clique', () => {
    it('🔒 sem policy, a acao NAO executa: fica pendente e avisa quem pode aprovar', async () => {
      const spec = cplSpec();
      const id = await createActive(spec);

      const action = await fire(id, spec);

      expect(action.status).toBe('pending');
      expect(action.hitlLevel).toBe('approve');
      // Prova negativa: ninguem recebeu o ALERTA (so o aviso de aprovacao) e
      // nenhum e-mail de alerta saiu.
      const managerInbox = await inbox(Role.MANAGER);
      expect(managerInbox.map((n) => n.kind)).toEqual(['automation.approval']);
      expect(emails).toHaveLength(0);
    });

    it('o clique de aprovacao executa e registra QUEM autorizou', async () => {
      const spec = cplSpec();
      const id = await createActive(spec);
      const action = await fire(id, spec);

      const approved = await http()
        .post(`/automations/actions/${action.id}/approve`)
        .set('Authorization', auth(Role.MANAGER))
        .expect(200);

      const body = approved.body as {
        status: string;
        decidedBy: string;
        actorUserId: string;
      };
      expect(body.status).toBe('executed');
      expect(body.decidedBy).toBe(userIdByRole.get(Role.MANAGER));
      expect(body.actorUserId).toBe(userIdByRole.get(Role.MANAGER));

      // Agora sim: notificacao in-app do alerta + e-mail.
      const operatorInbox = await inbox(Role.OPERATOR);
      expect(operatorInbox.some((n) => n.kind === 'automation.alert')).toBe(
        true,
      );
      expect(emails).toHaveLength(1);
      expect(emails[0].text).toContain('passou de 50');
    });

    it('rejeitar registra a decisao e nao executa nada', async () => {
      const spec = cplSpec();
      const id = await createActive(spec);
      const action = await fire(id, spec);

      const res = await http()
        .post(`/automations/actions/${action.id}/reject`)
        .set('Authorization', auth(Role.MANAGER))
        .send({ reason: 'falso positivo' })
        .expect(200);

      expect((res.body as { status: string }).status).toBe('rejected');
      expect(emails).toHaveLength(0);
      const operatorInbox = await inbox(Role.OPERATOR);
      expect(operatorInbox.some((n) => n.kind === 'automation.alert')).toBe(
        false,
      );
    });

    it('acao ja resolvida nao pode ser aprovada de novo (409)', async () => {
      const spec = cplSpec();
      const id = await createActive(spec);
      const action = await fire(id, spec);
      await http()
        .post(`/automations/actions/${action.id}/approve`)
        .set('Authorization', auth(Role.MANAGER))
        .expect(200);

      await http()
        .post(`/automations/actions/${action.id}/approve`)
        .set('Authorization', auth(Role.MANAGER))
        .expect(409);
      expect(emails).toHaveLength(1);
    });

    it('🔴 dois cliques SIMULTANEOS produzem um efeito colateral so', async () => {
      // O 409 acima e sequencial: o status ja mudou quando o segundo chega.
      // Aqui os dois pedidos correm juntos e passam pela mesma checagem — quem
      // serializa e o UPDATE condicional no Postgres, nao a leitura.
      const spec = cplSpec();
      const id = await createActive(spec);
      const action = await fire(id, spec);

      const click = () =>
        http()
          .post(`/automations/actions/${action.id}/approve`)
          .set('Authorization', auth(Role.MANAGER));
      const [first, second] = await Promise.all([click(), click()]);

      const codes = [first.status, second.status].sort();
      expect(codes).toEqual([200, 409]);
      expect(emails).toHaveLength(1);
      const operatorInbox = await inbox(Role.OPERATOR);
      expect(
        operatorInbox.filter((n) => n.kind === 'automation.alert'),
      ).toHaveLength(1);
    });
  });

  describe('matriz de HITL (nivel × acao × papel)', () => {
    it('🔒 papel abaixo do exigido recebe 403 e NADA executa', async () => {
      await setPolicy('notify', 'approve', 'manager').expect(200);
      const spec = cplSpec();
      const id = await createActive(spec);
      const action = await fire(id, spec);

      await http()
        .post(`/automations/actions/${action.id}/approve`)
        .set('Authorization', auth(Role.OPERATOR))
        .expect(403);

      expect(emails).toHaveLength(0);
      const stored = await http()
        .get(`/automations/actions/${action.id}`)
        .set('Authorization', auth(Role.OPERATOR))
        .expect(200);
      expect((stored.body as { status: string }).status).toBe('pending');
    });

    it('autonomo (opt-in do tenant) executa sem clique', async () => {
      await setPolicy('notify', 'autonomous').expect(200);
      const spec = cplSpec();
      const id = await createActive(spec);

      const action = await fire(id, spec);

      expect(action.status).toBe('executed');
      expect(emails).toHaveLength(1);
      const operatorInbox = await inbox(Role.OPERATOR);
      expect(operatorInbox.some((n) => n.kind === 'automation.alert')).toBe(
        true,
      );
    });

    it('🔒 `suggest` avisa mas NUNCA executa, nem com aprovacao de admin', async () => {
      await setPolicy('notify', 'suggest').expect(200);
      const spec = cplSpec();
      const id = await createActive(spec);

      const action = await fire(id, spec);
      expect(action.status).toBe('suggested');

      await http()
        .post(`/automations/actions/${action.id}/approve`)
        .set('Authorization', auth(Role.ADMIN))
        .expect(409);
      expect(emails).toHaveLength(0);
      const ownerInbox = await inbox(Role.OPERATOR);
      expect(ownerInbox.map((n) => n.kind)).toEqual(['automation.suggestion']);
    });

    it('🔒 alto risco NAO pode ser configurado como autonomo (400)', async () => {
      const res = await setPolicy('webhook', 'autonomous').expect(400);
      expect(JSON.stringify(res.body)).toMatch(/nunca autonoma/);
    });

    it('mudar a politica e privilegio de ADMIN; ler e de operador', async () => {
      await http()
        .put('/automations/action-policies/notify')
        .set('Authorization', auth(Role.MANAGER))
        .send({ level: 'autonomous' })
        .expect(403);

      const res = await http()
        .get('/automations/action-policies')
        .set('Authorization', auth(Role.OPERATOR))
        .expect(200);
      // O default aparece mesmo sem linha configurada.
      expect(res.body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ actionType: 'notify', level: 'approve' }),
          expect.objectContaining({ actionType: 'webhook', risk: 'high' }),
        ]),
      );
    });
  });

  describe('acao create_task no Kanban', () => {
    async function board(): Promise<string> {
      const created = await http()
        .post('/boards')
        .set('Authorization', auth(Role.OPERATOR))
        .send({ name: `Board ${randomUUID().slice(0, 6)}` })
        .expect(201);
      const boardId = (created.body as { id: string }).id;
      await http()
        .post(`/boards/${boardId}/columns`)
        .set('Authorization', auth(Role.OPERATOR))
        .send({ name: 'A fazer' })
        .expect(201);
      return boardId;
    }

    it('cria a tarefa de verdade, na primeira coluna do quadro', async () => {
      const boardId = await board();
      await setPolicy('create_task', 'autonomous').expect(200);
      const spec = cplSpec({
        action: { type: 'create_task', boardId, title: 'Revisar CPL' },
        channels: [],
      });
      const id = await createActive(spec);

      const action = await fire(id, spec);
      expect(action.status).toBe('executed');

      const loaded = await http()
        .get(`/boards/${boardId}`)
        .set('Authorization', auth(Role.OPERATOR))
        .expect(200);
      const columns = (
        loaded.body as {
          columns: { cards: { title: string; description: string }[] }[];
        }
      ).columns;
      expect(columns[0].cards).toHaveLength(1);
      expect(columns[0].cards[0].title).toBe('Revisar CPL');
      expect(columns[0].cards[0].description).toContain('passou de 50');
    });

    it('🔒 sem aprovacao, o card NAO e criado', async () => {
      const boardId = await board();
      const spec = cplSpec({
        action: { type: 'create_task', boardId, title: 'Nao deve existir' },
        channels: [],
      });
      const id = await createActive(spec);

      const action = await fire(id, spec);
      expect(action.status).toBe('pending');

      const loaded = await http()
        .get(`/boards/${boardId}`)
        .set('Authorization', auth(Role.OPERATOR))
        .expect(200);
      const columns = (loaded.body as { columns: { cards: unknown[] }[] })
        .columns;
      expect(columns[0].cards).toHaveLength(0);
    });
  });

  describe('trilha de auditoria', () => {
    it('toda acao vira linha com nivel, risco, decisao e resultado', async () => {
      await setPolicy('notify', 'autonomous').expect(200);
      const spec = cplSpec();
      const id = await createActive(spec);
      await fire(id, spec);

      const res = await http()
        .get('/automations/actions')
        .set('Authorization', auth(Role.OPERATOR))
        .expect(200);
      const [entry] = res.body as {
        actionType: string;
        risk: string;
        hitlLevel: string;
        minApproverRole: string;
        status: string;
        payload: { summary: string; observedValue: number };
        result: { detail: string };
        actorUserId: string;
      }[];

      expect(entry).toMatchObject({
        actionType: 'notify',
        risk: 'low',
        hitlLevel: 'autonomous',
        status: 'executed',
      });
      // O que o humano leria para decidir fica gravado com a ação.
      expect(entry.payload.observedValue).toBe(75);
      expect(entry.payload.summary).toContain('passou de 50');
      expect(entry.result.detail).toContain('destinatario');
      expect(entry.actorUserId).toBe(userIdByRole.get(Role.OPERATOR));
    });

    it('a fila filtra por status', async () => {
      const spec = cplSpec();
      const id = await createActive(spec);
      await fire(id, spec);

      const res = await http()
        .get('/automations/actions?status=pending')
        .set('Authorization', auth(Role.OPERATOR))
        .expect(200);
      expect((res.body as unknown[]).length).toBe(1);
    });
  });

  describe('caixa de entrada', () => {
    it('cada usuario ve so as proprias notificacoes, e marca como lida', async () => {
      await setPolicy('notify', 'autonomous').expect(200);
      const spec = cplSpec();
      const id = await createActive(spec);
      await fire(id, spec);

      // A automação foi criada pelo OPERADOR: é dele o alerta.
      const owner = await inbox(Role.OPERATOR);
      expect(owner).toHaveLength(1);
      expect(await inbox(Role.USER)).toHaveLength(0);

      const unread = await http()
        .get('/notifications/unread-count')
        .set('Authorization', auth(Role.OPERATOR))
        .expect(200);
      expect((unread.body as { unread: number }).unread).toBe(1);

      const notificationId = (
        await admin.query<{ id: string }>(
          `SELECT id FROM notifications WHERE tenant_id = $1 LIMIT 1`,
          [tenantA],
        )
      ).rows[0].id;

      // 🔒 Outro usuário não consegue marcar a notificação alheia como lida.
      await http()
        .post(`/notifications/${notificationId}/read`)
        .set('Authorization', auth(Role.USER))
        .expect(404);

      await http()
        .post(`/notifications/${notificationId}/read`)
        .set('Authorization', auth(Role.OPERATOR))
        .expect(200);
      const after = await http()
        .get('/notifications/unread-count')
        .set('Authorization', auth(Role.OPERATOR))
        .expect(200);
      expect((after.body as { unread: number }).unread).toBe(0);
    });
  });

  describe('acao nao suportada', () => {
    it('🔒 ativar automacao com webhook e recusado com motivo claro', async () => {
      const created = await http()
        .post('/automations')
        .set('Authorization', auth(Role.OPERATOR))
        .send({
          name: `webhook ${randomUUID().slice(0, 6)}`,
          spec: cplSpec({
            action: { type: 'webhook', url: 'https://exemplo.com/hook' },
            channels: [],
          }),
        })
        .expect(201);

      const res = await http()
        .post(`/automations/${(created.body as { id: string }).id}/status`)
        .set('Authorization', auth(Role.MANAGER))
        .send({ status: 'active' })
        .expect(400);
      expect(JSON.stringify(res.body)).toMatch(/nao e suportada/);
    });
  });
});
