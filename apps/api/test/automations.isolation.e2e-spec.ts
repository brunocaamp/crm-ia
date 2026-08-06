import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApp } from '../src/app.config';
import { AppModule } from '../src/app.module';
import { EVENT_BUS } from '../src/bus/event-bus.interface';
import { ActionPolicyService } from '../src/automations/action-policy.service';
import { AutomationActionsService } from '../src/automations/automation-actions.service';
import { AutomationRunsService } from '../src/automations/automation-runs.service';
import { AutomationKillSwitchService } from '../src/automations/kill-switch.service';
import type { AutomationSpec } from '../src/automations/spec/automation-spec';
import { NotificationsService } from '../src/notifications/notifications.service';
import {
  automationActions,
  automationKillSwitch,
  automationRuns,
  automationVersions,
  automations,
  notifications,
} from '../src/db/schema';
import { TenantDbService } from '../src/db/tenant-db.service';

// Isolamento por tenant das automações (F3-T3), em duas camadas:
//  1) HTTP: o tenant A recebe 404 ao ler/editar/versionar/apagar recurso do B.
//  2) DADOS: SELECT na tabela CRUA sob `withTenant`, SEM WHERE de tenant — quem
//     filtra é a RLS (mesma regra da etl/metrics/kanban isolation).
// Também prova que o LIMITE por tenant é por-tenant (as de B não contam para A).
//
// Requer Postgres de pé + migrations.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const APP_DATABASE_URL =
  process.env.APP_DATABASE_URL ??
  'postgresql://app_user:app-change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

jest.setTimeout(40000);

function validSpec(): Record<string, unknown> {
  return {
    trigger: { type: 'cron', expression: '0 9 * * 1' },
    source: 'meta_ads',
    metric: 'spend',
    condition: { operator: 'gt', threshold: 1000 },
    action: { type: 'notify', message: 'x' },
    channels: ['email'],
    scope: {},
  };
}

function rootMessage(error: unknown): string {
  let current: unknown = error;
  let message = String(error);
  const seen = new Set<unknown>();
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    message = current.message;
    current = current.cause;
  }
  return message;
}

async function expectRejection(
  promise: Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).not.toBeNull();
  expect(rootMessage(error)).toMatch(pattern);
}

describe('Automations — isolamento por tenant (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let appPool: Pool;
  let tenantDb: TenantDbService;
  let tenantA: string;
  let tenantB: string;
  let tokenA: string;
  let automationA: string;
  let automationB: string;

  async function cleanup(): Promise<void> {
    await admin.query(
      `DELETE FROM automations WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'auto-iso-%')`,
    );
    // Notificações e políticas não penduram na automação (só somem com o
    // tenant), então a limpeza é explícita.
    await admin.query(
      `DELETE FROM notifications WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'auto-iso-%')`,
    );
    await admin.query(
      `DELETE FROM automation_action_policies WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'auto-iso-%')`,
    );
    await admin.query(
      `DELETE FROM memberships WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'auto-iso-%')`,
    );
    await admin.query(`DELETE FROM users WHERE email LIKE 'auto-iso-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'auto-iso-%'`);
  }

  // signup entra como 'user'; sobe para admin de propósito: com o teto máximo de
  // RBAC, a ÚNICA coisa que barra o A de tocar a automação do B é o isolamento
  // por tenant (404) — não um 403 de papel insuficiente, que mascararia a
  // fronteira que este arquivo existe para provar.
  async function adminToken(tenantId: string): Promise<string> {
    const email = `auto-iso-${randomUUID()}@example.com`;
    await request(app.getHttpServer())
      .post('/auth/signup')
      .send({ tenantId, email, password: PASSWORD, name: 'Iso' })
      .expect(201);
    await admin.query(
      `UPDATE memberships SET role_id = (SELECT id FROM roles WHERE slug = 'admin')
       WHERE tenant_id = $1 AND user_id = (SELECT id FROM users WHERE email = $2)`,
      [tenantId, email],
    );
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ tenantId, email, password: PASSWORD })
      .expect(200);
    return (res.body as { accessToken: string }).accessToken;
  }

  async function seed(token: string): Promise<string> {
    const res = await request(app.getHttpServer())
      .post('/automations')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: `auto-iso-${randomUUID()}`, spec: validSpec() })
      .expect(201);
    return (res.body as { id: string }).id;
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    appPool = new Pool({ connectionString: APP_DATABASE_URL });
    tenantDb = new TenantDbService();
    await cleanup();

    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('Auto Iso A', 'auto-iso-a'), ('Auto Iso B', 'auto-iso-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seeded.rows[0].id, seeded.rows[1].id];

    const fakeBus = {
      publish: () => Promise.resolve(),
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

    tokenA = await adminToken(tenantA);
    const tokenB = await adminToken(tenantB);
    automationA = await seed(tokenA);
    automationB = await seed(tokenB);
  });

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await appPool.end();
    await tenantDb.onModuleDestroy();
    await app.close();
  });

  function asA(): string {
    return `Bearer ${tokenA}`;
  }

  // --- Camada HTTP ---

  it('A não vê a automação do B na listagem, e recebe 404 ao lê-la', async () => {
    const list = await request(app.getHttpServer())
      .get('/automations')
      .set('Authorization', asA())
      .expect(200);
    const ids = (list.body as Array<{ id: string }>).map((a) => a.id);
    expect(ids).toContain(automationA);
    expect(ids).not.toContain(automationB);

    await request(app.getHttpServer())
      .get(`/automations/${automationB}`)
      .set('Authorization', asA())
      .expect(404);
    await request(app.getHttpServer())
      .get(`/automations/${automationB}/versions`)
      .set('Authorization', asA())
      .expect(404);
  });

  it('A não edita, muda status nem apaga a automação do B (404)', async () => {
    await request(app.getHttpServer())
      .patch(`/automations/${automationB}`)
      .set('Authorization', asA())
      .send({ name: 'hijack' })
      .expect(404);
    await request(app.getHttpServer())
      .post(`/automations/${automationB}/status`)
      .set('Authorization', asA())
      .send({ status: 'active' })
      .expect(404);
    await request(app.getHttpServer())
      .delete(`/automations/${automationB}`)
      .set('Authorization', asA())
      .expect(404);
  });

  // --- Camada de dados (RLS na tabela crua) ---

  it('as automações/versões do B são invisíveis para o A num SELECT sem WHERE', async () => {
    const aRows = await tenantDb.withTenant(tenantA, (tx) =>
      tx.select().from(automations),
    );
    const aVersions = await tenantDb.withTenant(tenantA, (tx) =>
      tx.select().from(automationVersions),
    );
    expect(aRows.map((a) => a.id)).toContain(automationA);
    expect(aRows.map((a) => a.id)).not.toContain(automationB);
    expect(aVersions.every((v) => v.automationId !== automationB)).toBe(true);
  });

  it('sem contexto de tenant, o app_user lê zero automações (fail-closed)', async () => {
    expect(
      (await appPool.query('SELECT * FROM automations')).rows,
    ).toHaveLength(0);
    expect(
      (await appPool.query('SELECT * FROM automation_versions')).rows,
    ).toHaveLength(0);
  });

  it('WITH CHECK: A não grava automação carimbada com o tenant do B', async () => {
    await expectRejection(
      tenantDb.withTenant(tenantA, (tx) =>
        tx.insert(automations).values({
          tenantId: tenantB, // <- o ponto do teste
          name: 'cross-tenant',
          spec: validSpec(),
        }),
      ),
      /row-level security/i,
    );
  });

  // --- Execução (F3-T5): ledger e kill switch ---

  it('A não lê as execuções do B (HTTP 404 e SELECT cru sob RLS)', async () => {
    const runs = app.get(AutomationRunsService);
    const enqueue = (tenantId: string, automationId: string) =>
      runs.enqueue(tenantId, {
        automationId,
        automationVersion: 1,
        spec: validSpec() as unknown as AutomationSpec,
        triggerKind: 'manual',
        dedupeKey: `iso:${randomUUID()}`,
        scheduledAt: new Date(),
      });
    const runA = await enqueue(tenantA, automationA);
    const runB = await enqueue(tenantB, automationB);

    // O ledger de uma automação alheia nem existe para o A.
    await request(app.getHttpServer())
      .get(`/automations/${automationB}/runs`)
      .set('Authorization', asA())
      .expect(404);

    // Sem WHERE de tenant DE PROPÓSITO: quem filtra é a policy.
    const rows = await tenantDb.withTenant(tenantA, (tx) =>
      tx.select().from(automationRuns),
    );
    expect(rows.map((r) => r.id)).toContain(runA.run.id);
    expect(rows.map((r) => r.id)).not.toContain(runB.run.id);
  });

  it('o kill switch do B não para o A (e A não lê o do B)', async () => {
    // O switch é por tenant: parar um workspace nunca cala o outro.
    const killSwitch = app.get(AutomationKillSwitchService);
    await killSwitch.set(tenantB, true, 'incidente do B', null);

    expect((await killSwitch.stoppedFor(tenantA)).stopped).toBe(false);
    expect((await killSwitch.stoppedFor(tenantB)).stopped).toBe(true);

    const rows = await tenantDb.withTenant(tenantA, (tx) =>
      tx.select().from(automationKillSwitch),
    );
    expect(rows.every((r) => r.tenantId !== tenantB)).toBe(true);
  });

  it('sem contexto de tenant, o app_user lê zero execuções (fail-closed)', async () => {
    expect(
      (await appPool.query('SELECT * FROM automation_runs')).rows,
    ).toHaveLength(0);
    expect(
      (await appPool.query('SELECT * FROM automation_kill_switch')).rows,
    ).toHaveLength(0);
  });

  it('WITH CHECK: A não grava execução carimbada com o tenant do B', async () => {
    await expectRejection(
      tenantDb.withTenant(tenantA, (tx) =>
        tx.insert(automationRuns).values({
          tenantId: tenantB, // <- o ponto do teste
          automationId: automationA,
          automationVersion: 1,
          spec: validSpec(),
          triggerKind: 'manual',
          dedupeKey: `cross:${randomUUID()}`,
          scheduledAt: new Date(),
        }),
      ),
      /row-level security/i,
    );
  });

  // --- Ações, política de HITL e notificações (F3-T6) ---

  it('A não lê as ações do B (HTTP 404 e SELECT cru sob RLS)', async () => {
    const runs = app.get(AutomationRunsService);
    const actions = app.get(AutomationActionsService);

    const seedAction = async (tenantId: string, automationId: string) => {
      const { run } = await runs.enqueue(tenantId, {
        automationId,
        automationVersion: 1,
        spec: validSpec() as unknown as AutomationSpec,
        triggerKind: 'manual',
        dedupeKey: `iso-action:${randomUUID()}`,
        scheduledAt: new Date(),
      });
      const { action } = await actions.record(tenantId, {
        automationId,
        runId: run.id,
        actionType: 'notify',
        risk: 'low',
        hitlLevel: 'approve',
        minApproverRole: 'operator',
        status: 'pending',
        payload: { summary: 'x' },
      });
      return action;
    };
    const actionA = await seedAction(tenantA, automationA);
    const actionB = await seedAction(tenantB, automationB);

    await request(app.getHttpServer())
      .get(`/automations/actions/${actionB.id}`)
      .set('Authorization', asA())
      .expect(404);

    const rows = await tenantDb.withTenant(tenantA, (tx) =>
      tx.select().from(automationActions),
    );
    expect(rows.map((row) => row.id)).toContain(actionA.id);
    expect(rows.map((row) => row.id)).not.toContain(actionB.id);
  });

  it('a política de HITL de um tenant não vaza para o outro', async () => {
    // Autonomia concedida por B não pode tornar a ação de A autônoma.
    const policies = app.get(ActionPolicyService);
    await policies.set(tenantB, 'notify', { level: 'autonomous' }, null);

    expect((await policies.resolve(tenantA, 'notify')).level).toBe('approve');
    expect((await policies.resolve(tenantB, 'notify')).level).toBe(
      'autonomous',
    );
  });

  it('as notificações do B são invisíveis para o A', async () => {
    const service = app.get(NotificationsService);
    const userA = (
      await admin.query<{ user_id: string }>(
        `SELECT user_id FROM memberships WHERE tenant_id = $1 LIMIT 1`,
        [tenantA],
      )
    ).rows[0].user_id;
    const userB = (
      await admin.query<{ user_id: string }>(
        `SELECT user_id FROM memberships WHERE tenant_id = $1 LIMIT 1`,
        [tenantB],
      )
    ).rows[0].user_id;

    await service.create(tenantA, {
      userId: userA,
      kind: 'automation.alert',
      title: 'A',
      body: 'a',
    });
    const forB = await service.create(tenantB, {
      userId: userB,
      kind: 'automation.alert',
      title: 'B',
      body: 'b',
    });

    const rows = await tenantDb.withTenant(tenantA, (tx) =>
      tx.select().from(notifications),
    );
    expect(rows.map((row) => row.id)).not.toContain(forB.id);
    expect(rows.every((row) => row.tenantId === tenantA)).toBe(true);
  });

  it('sem contexto de tenant, o app_user lê zero ações/notificações (fail-closed)', async () => {
    expect(
      (await appPool.query('SELECT * FROM automation_actions')).rows,
    ).toHaveLength(0);
    expect(
      (await appPool.query('SELECT * FROM notifications')).rows,
    ).toHaveLength(0);
    expect(
      (await appPool.query('SELECT * FROM automation_action_policies')).rows,
    ).toHaveLength(0);
  });

  it('WITH CHECK: A não grava notificação carimbada com o tenant do B', async () => {
    const userA = (
      await admin.query<{ user_id: string }>(
        `SELECT user_id FROM memberships WHERE tenant_id = $1 LIMIT 1`,
        [tenantA],
      )
    ).rows[0].user_id;
    await expectRejection(
      tenantDb.withTenant(tenantA, (tx) =>
        tx.insert(notifications).values({
          tenantId: tenantB, // <- o ponto do teste
          userId: userA,
          kind: 'automation.alert',
          title: 'cross-tenant',
          body: 'x',
        }),
      ),
      /row-level security/i,
    );
  });

  it('o limite por tenant é POR-TENANT: as automações de B não contam para A', async () => {
    // Teto 1. B já tem 1 (seed). A também tem 1 (seed) — para provar que o teto é
    // por-tenant, zera as de A e cria 1: deve passar mesmo com B no seu próprio
    // teto. (Se o COUNT fosse global, a de B faria a de A estourar.)
    await admin.query(`DELETE FROM automations WHERE tenant_id = $1`, [
      tenantA,
    ]);
    const previous = process.env.AUTOMATION_MAX_PER_TENANT;
    process.env.AUTOMATION_MAX_PER_TENANT = '1';
    try {
      await request(app.getHttpServer())
        .post('/automations')
        .set('Authorization', asA())
        .send({ name: 'a-unica', spec: validSpec() })
        .expect(201);
    } finally {
      if (previous === undefined) delete process.env.AUTOMATION_MAX_PER_TENANT;
      else process.env.AUTOMATION_MAX_PER_TENANT = previous;
    }
  });
});
