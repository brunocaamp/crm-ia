import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { EventEnvelope } from '@crm-ia/shared';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApp } from '../src/app.config';
import {
  AiClientService,
  type AutomationParseAgentResult,
} from '../src/ai-client/ai-client.service';
import { AppModule } from '../src/app.module';
import { Role } from '../src/authz/role';
import { EVENT_BUS } from '../src/bus/event-bus.interface';

// Schema declarativo de automação + validação + versionamento (F3-T3): CRUD,
// versionamento, transições de status, limite por tenant, RBAC e rejeição de
// spec inválida com erro claro. O event bus é um fake que CAPTURA os envelopes
// (sem Redis). Isolamento por tenant fica em automations.isolation.e2e-spec.ts.
//
// Requer Postgres de pé + migrations aplicadas.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

jest.setTimeout(40000);

interface CapturedEvent {
  topic: string;
  envelope: EventEnvelope<Record<string, unknown>>;
}

function validSpec(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    trigger: { type: 'cron', expression: '0 9 * * 1' },
    source: 'meta_ads',
    metric: 'spend',
    condition: {
      operator: 'gt',
      threshold: 1000,
      filters: { level: 'campaign' },
    },
    action: { type: 'notify', message: 'Gasto alto' },
    channels: ['email'],
    scope: {},
    ...overrides,
  };
}

describe('Automations (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let tenantA: string;
  const tokenByRole = new Map<Role, string>();
  const events: CapturedEvent[] = [];
  // Resultado que o AiClientService mockado devolve no /parse (mutavel por teste).
  let parseResult: AutomationParseAgentResult;

  async function cleanup(): Promise<void> {
    await admin.query(
      `DELETE FROM automations WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'auto-test-%')`,
    );
    await admin.query(
      `DELETE FROM memberships WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'auto-test-%')`,
    );
    await admin.query(`DELETE FROM users WHERE email LIKE 'auto-test-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'auto-test-%'`);
  }

  async function tokenFor(tenantId: string, role: Role): Promise<string> {
    const email = `auto-test-${role}-${randomUUID()}@example.com`;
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

  function auth(role: Role): string {
    return `Bearer ${tokenByRole.get(role)!}`;
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();

    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES ('Auto Test A', 'auto-test-a') RETURNING id`,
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

    // Parser NL (F3-T4): o agente do services/ai e mockado no BFF — o e2e prova
    // o wiring do endpoint (RBAC, tenant do contexto, validacao F3-T3 + resumo),
    // nao a chamada HTTP nem a qualidade do LLM.
    const fakeAiClient = {
      parseAutomation: (): Promise<AutomationParseAgentResult> =>
        Promise.resolve(parseResult),
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(EVENT_BUS)
      .useValue(fakeBus)
      .overrideProvider(AiClientService)
      .useValue(fakeAiClient)
      .compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();

    for (const role of [Role.USER, Role.OPERATOR, Role.MANAGER, Role.ADMIN]) {
      tokenByRole.set(role, await tokenFor(tenantA, role));
    }
  });

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await app.close();
  });

  async function createAutomation(
    spec = validSpec(),
    name = `auto-${randomUUID()}`,
  ): Promise<string> {
    const res = await request(app.getHttpServer())
      .post('/automations')
      .set('Authorization', auth(Role.OPERATOR))
      .send({ name, spec })
      .expect(201);
    return (res.body as { id: string }).id;
  }

  it('cria uma automação válida em rascunho, na versão 1', async () => {
    const res = await request(app.getHttpServer())
      .post('/automations')
      .set('Authorization', auth(Role.OPERATOR))
      .send({ name: 'Gasto alto', spec: validSpec() })
      .expect(201);
    const body = res.body as { id: string; status: string; version: number };
    expect(body.status).toBe('draft');
    expect(body.version).toBe(1);
    expect(events.some((e) => e.topic === 'automation.created')).toBe(true);
  });

  it('rejeita spec inválida com 400 e lista de erros claros', async () => {
    const res = await request(app.getHttpServer())
      .post('/automations')
      .set('Authorization', auth(Role.OPERATOR))
      .send({
        name: 'Inválida',
        spec: validSpec({ metric: 'nao_existe', source: 'meta_ads' }),
      })
      .expect(400);
    const body = res.body as { errors?: string[] };
    expect(Array.isArray(body.errors)).toBe(true);
    expect(body.errors!.join(' ')).toContain('métrica desconhecida');
  });

  it('editar cria uma nova versão e mantém o histórico', async () => {
    const id = await createAutomation();

    await request(app.getHttpServer())
      .patch(`/automations/${id}`)
      .set('Authorization', auth(Role.OPERATOR))
      .send({
        spec: validSpec({ condition: { operator: 'gt', threshold: 2000 } }),
        note: 'subi o limiar',
      })
      .expect(200);
    const v3 = await request(app.getHttpServer())
      .patch(`/automations/${id}`)
      .set('Authorization', auth(Role.OPERATOR))
      .send({ name: 'Renomeada' })
      .expect(200);
    expect((v3.body as { version: number }).version).toBe(3);

    const versions = await request(app.getHttpServer())
      .get(`/automations/${id}/versions`)
      .set('Authorization', auth(Role.OPERATOR))
      .expect(200);
    const list = versions.body as Array<{ version: number; name: string }>;
    expect(list.map((v) => v.version)).toEqual([3, 2, 1]);
    expect(list[0].name).toBe('Renomeada');

    // A versão 2 guarda o limiar de 2000 (snapshot da 1ª edição).
    const v2 = await request(app.getHttpServer())
      .get(`/automations/${id}/versions/2`)
      .set('Authorization', auth(Role.OPERATOR))
      .expect(200);
    const spec2 = (v2.body as { spec: { condition: { threshold: number } } })
      .spec;
    expect(spec2.condition.threshold).toBe(2000);
  });

  it('transições de status: ativar (gestor) e pausar; transição inválida = 400', async () => {
    const id = await createAutomation();

    // Operador não pode mudar status (403 antes de qualquer transição).
    await request(app.getHttpServer())
      .post(`/automations/${id}/status`)
      .set('Authorization', auth(Role.OPERATOR))
      .send({ status: 'active' })
      .expect(403);

    // Transição inválida a nível de serviço: draft -> paused não é permitido.
    const invalid = await request(app.getHttpServer())
      .post(`/automations/${id}/status`)
      .set('Authorization', auth(Role.MANAGER))
      .send({ status: 'paused' })
      .expect(400);
    expect((invalid.body as { message: string }).message).toContain(
      'transicao',
    );

    // Gestor ativa (draft -> active).
    const activated = await request(app.getHttpServer())
      .post(`/automations/${id}/status`)
      .set('Authorization', auth(Role.MANAGER))
      .send({ status: 'active' })
      .expect(200);
    expect((activated.body as { status: string }).status).toBe('active');
    expect(events.some((e) => e.topic === 'automation.status_changed')).toBe(
      true,
    );

    // active -> paused ok.
    await request(app.getHttpServer())
      .post(`/automations/${id}/status`)
      .set('Authorization', auth(Role.MANAGER))
      .send({ status: 'paused' })
      .expect(200);

    // paused -> paused não é transição; mas o alvo válido do DTO é active/paused.
    // Testa uma transição inválida real: reativar e tentar "active" de novo é
    // idempotente; para inválida, força draft não é aceito pelo DTO (400 no pipe).
    await request(app.getHttpServer())
      .post(`/automations/${id}/status`)
      .set('Authorization', auth(Role.MANAGER))
      .send({ status: 'draft' })
      .expect(400);
  });

  it('editar não muda o status (rascunho continua rascunho)', async () => {
    const id = await createAutomation();
    await request(app.getHttpServer())
      .patch(`/automations/${id}`)
      .set('Authorization', auth(Role.OPERATOR))
      .send({ name: 'x' })
      .expect(200);
    const got = await request(app.getHttpServer())
      .get(`/automations/${id}`)
      .set('Authorization', auth(Role.OPERATOR))
      .expect(200);
    expect((got.body as { status: string }).status).toBe('draft');
  });

  it('RBAC: user não lista (403); apagar exige admin', async () => {
    const id = await createAutomation();
    await request(app.getHttpServer())
      .get('/automations')
      .set('Authorization', auth(Role.USER))
      .expect(403);
    await request(app.getHttpServer())
      .delete(`/automations/${id}`)
      .set('Authorization', auth(Role.MANAGER))
      .expect(403);
    await request(app.getHttpServer())
      .delete(`/automations/${id}`)
      .set('Authorization', auth(Role.ADMIN))
      .expect(204);
    await request(app.getHttpServer())
      .get(`/automations/${id}`)
      .set('Authorization', auth(Role.OPERATOR))
      .expect(404);
  });

  it('limite por tenant: além do teto = 409 com mensagem clara', async () => {
    // Zera as automações do tenant e fixa o teto em 1 para este teste.
    await admin.query(`DELETE FROM automations WHERE tenant_id = $1`, [
      tenantA,
    ]);
    const previous = process.env.AUTOMATION_MAX_PER_TENANT;
    process.env.AUTOMATION_MAX_PER_TENANT = '1';
    try {
      await createAutomation();
      const res = await request(app.getHttpServer())
        .post('/automations')
        .set('Authorization', auth(Role.OPERATOR))
        .send({ name: 'segunda', spec: validSpec() })
        .expect(409);
      expect((res.body as { message: string }).message).toContain('limite');
    } finally {
      if (previous === undefined) delete process.env.AUTOMATION_MAX_PER_TENANT;
      else process.env.AUTOMATION_MAX_PER_TENANT = previous;
    }
  });

  // --- Parser NL -> spec + confirmacao (F3-T4) -------------------------------

  it('POST /parse exige OPERATOR (user comum = 403)', async () => {
    await request(app.getHttpServer())
      .post('/automations/parse')
      .set('Authorization', auth(Role.USER))
      .send({ utterance: 'me avise se o gasto passar de 100' })
      .expect(403);
  });

  it('POST /parse: frase clara vira spec validada + resumo humano', async () => {
    parseResult = {
      runId: 'run-1',
      status: 'completed',
      reason: null,
      cached: false,
      kind: 'spec',
      suggestedName: 'Gasto alto no Meta',
      clarification: null,
      spec: {
        trigger: {
          type: 'cron',
          expression: '0 9 * * *',
          timezone: 'America/Sao_Paulo',
        },
        source: 'meta_ads',
        metric: 'spend',
        condition: { operator: 'gt', threshold: 100 },
        action: { type: 'notify', message: 'gasto alto' },
        channels: ['in_app'],
        scope: {},
      },
    };

    const res = await request(app.getHttpServer())
      .post('/automations/parse')
      .set('Authorization', auth(Role.OPERATOR))
      .send({ utterance: 'me avise no app se o gasto do Meta passar de 100' })
      .expect(200);

    const body = res.body as {
      status: string;
      summary: string;
      suggestedName: string;
      spec: { metric: string; source: string };
    };
    expect(body.status).toBe('parsed');
    expect(body.spec.metric).toBe('spend');
    expect(body.summary).toContain('Investimento (Meta Ads)');
    expect(body.summary).toContain('passar de 100');
    expect(body.suggestedName).toBe('Gasto alto no Meta');
  });

  it('POST /parse: frase ambigua devolve pedido de esclarecimento', async () => {
    parseResult = {
      runId: 'run-2',
      status: 'completed',
      reason: null,
      cached: false,
      kind: 'clarification',
      suggestedName: null,
      spec: null,
      clarification: 'Qual metrica devo monitorar e a partir de qual valor?',
    };

    const res = await request(app.getHttpServer())
      .post('/automations/parse')
      .set('Authorization', auth(Role.OPERATOR))
      .send({ utterance: 'faca alguma coisa com meus dados' })
      .expect(200);

    const body = res.body as { status: string; question: string };
    expect(body.status).toBe('needs_clarification');
    expect(body.question).toContain('metrica');
  });

  it('POST /parse: spec do agente que nao valida (F3-T3) volta como invalid', async () => {
    parseResult = {
      runId: 'run-3',
      status: 'completed',
      reason: null,
      cached: false,
      kind: 'spec',
      suggestedName: null,
      clarification: null,
      spec: {
        trigger: { type: 'cron', expression: '0 9 * * *' },
        source: 'gsc',
        metric: 'spend', // gsc nao emite spend
        condition: { operator: 'gt', threshold: 1 },
        action: { type: 'notify' },
        channels: ['in_app'],
        scope: {},
      },
    };

    const res = await request(app.getHttpServer())
      .post('/automations/parse')
      .set('Authorization', auth(Role.OPERATOR))
      .send({ utterance: 'gasto do search console acima de 1' })
      .expect(200);

    const body = res.body as { status: string; errors: string[] };
    expect(body.status).toBe('invalid');
    expect(Array.isArray(body.errors)).toBe(true);
  });
});
