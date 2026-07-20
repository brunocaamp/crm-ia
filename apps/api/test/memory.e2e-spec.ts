import { randomUUID } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApp } from '../src/app.config';
import { AppModule } from '../src/app.module';

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

jest.setTimeout(60000);

interface Tokens {
  accessToken: string;
  refreshToken: string;
}

interface FakeBody {
  model?: string;
  messages?: Array<{ role: string; content: string }>;
  stream?: boolean;
  input?: string | string[];
}

interface FakeRequest {
  path: string;
  body: FakeBody;
}

// Vetor determinístico de 3072 dims (halfvec) — [1,0,0,...]. Seed e query usam
// o MESMO vetor → distancia de cosseno 0 (match perfeito), abaixo do limiar.
const DIM = 3072;
const QUERY_VECTOR = [1, ...Array<number>(DIM - 1).fill(0)];
const VECTOR_LITERAL = `[${QUERY_VECTOR.join(',')}]`;

// Fake gateway (F1-T3): /v1/embeddings devolve o vetor determinístico;
// /v1/chat/completions stream (envio) devolve SSE; non-stream (resumo do
// worker) devolve JSON. Grava cada request pra inspecao.
function startFakeGateway(): Promise<{
  url: string;
  requests: FakeRequest[];
  close: () => Promise<void>;
}> {
  const requests: FakeRequest[] = [];
  const server = http.createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        const path = req.url ?? '';
        const body: FakeBody = raw ? (JSON.parse(raw) as FakeBody) : {};
        requests.push({ path, body });

        if (path.includes('/v1/embeddings')) {
          const inputs: string[] = Array.isArray(body.input)
            ? body.input
            : [body.input ?? ''];
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              object: 'list',
              model: body.model,
              provider: 'openai',
              data: inputs.map((_, index) => ({
                index,
                embedding: QUERY_VECTOR,
              })),
              usage: { prompt_tokens: 5, total_tokens: 5 },
            }),
          );
          return;
        }

        // /v1/chat/completions
        if (body.stream === false) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-x',
              object: 'chat.completion',
              model: 'gpt-4o-mini',
              provider: 'openai',
              choices: [
                {
                  message: { role: 'assistant', content: 'nota de memoria' },
                  finish_reason: 'stop',
                },
              ],
              usage: {
                prompt_tokens: 10,
                completion_tokens: 4,
                total_tokens: 14,
              },
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-4o-mini","provider":"openai","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n`,
        );
        res.write(
          `data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-4o-mini","provider":"openai","choices":[{"index":0,"delta":{"content":"resposta"}}]}\n\n`,
        );
        res.write(
          `data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-4o-mini","provider":"openai","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14,"cost_usd":0.000009}}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    },
  );
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

describe('Memory + RAG (e2e) 🔒', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let gateway: Awaited<ReturnType<typeof startFakeGateway>>;

  async function cleanup(): Promise<void> {
    await admin.query(`DELETE FROM projects WHERE name LIKE 'mem-test-%'`);
    await admin.query(
      `DELETE FROM memberships WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'mem-test-%')`,
    );
    await admin.query(`DELETE FROM users WHERE email LIKE 'mem-test-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'mem-test-%'`);
  }

  async function seedTenant(slug: string): Promise<string> {
    const res = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES ($1, $2) RETURNING id`,
      [slug, slug],
    );
    return res.rows[0].id;
  }

  async function signupOperator(
    tenantId: string,
  ): Promise<{ token: string; userId: string }> {
    const email = `mem-test-${randomUUID()}@example.com`;
    await request(app.getHttpServer())
      .post('/auth/signup')
      .send({ tenantId, email, password: PASSWORD, name: 'User' })
      .expect(201);
    await admin.query(
      `UPDATE memberships SET role_id = (SELECT id FROM roles WHERE slug = 'operator')
       WHERE tenant_id = $1 AND user_id = (SELECT id FROM users WHERE email = $2)`,
      [tenantId, email],
    );
    const login = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ tenantId, email, password: PASSWORD })
      .expect(200);
    const userRow = await admin.query<{ id: string }>(
      `SELECT id FROM users WHERE email = $1`,
      [email],
    );
    return {
      token: (login.body as Tokens).accessToken,
      userId: userRow.rows[0].id,
    };
  }

  async function createProject(token: string): Promise<string> {
    const res = await request(app.getHttpServer())
      .post('/projects')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: `mem-test-project-${randomUUID()}` })
      .expect(201);
    return (res.body as { id: string }).id;
  }

  // Insere memoria direto (admin, bypassa RLS) com embedding conhecido.
  async function seedMemory(
    tenantId: string,
    projectId: string,
    userId: string,
    content: string,
  ): Promise<void> {
    await admin.query(
      `INSERT INTO memories (tenant_id, project_id, user_id, content, embedding)
       VALUES ($1, $2, $3, $4, $5::halfvec)`,
      [tenantId, projectId, userId, content, VECTOR_LITERAL],
    );
  }

  async function countMemories(userId: string): Promise<number> {
    const res = await admin.query<{ count: string }>(
      `SELECT count(*)::int AS count FROM memories WHERE user_id = $1`,
      [userId],
    );
    return Number(res.rows[0].count);
  }

  function auth(token: string): string {
    return `Bearer ${token}`;
  }

  beforeAll(async () => {
    gateway = await startFakeGateway();
    process.env.AI_SERVICE_URL = gateway.url;

    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await app.close();
    await gateway.close();
  });

  describe('consentimento', () => {
    it('defaults to opted-out and toggles via PUT', async () => {
      const tenantId = await seedTenant(
        `mem-test-consent-${randomUUID().slice(0, 8)}`,
      );
      const { token } = await signupOperator(tenantId);
      const projectId = await createProject(token);

      const before = await request(app.getHttpServer())
        .get(`/projects/${projectId}/memory/consent`)
        .set('Authorization', auth(token))
        .expect(200);
      expect(before.body).toEqual({ optedIn: false });

      await request(app.getHttpServer())
        .put(`/projects/${projectId}/memory/consent`)
        .set('Authorization', auth(token))
        .send({ optedIn: true })
        .expect(200);

      const after = await request(app.getHttpServer())
        .get(`/projects/${projectId}/memory/consent`)
        .set('Authorization', auth(token))
        .expect(200);
      expect(after.body).toEqual({ optedIn: true });
    });
  });

  describe('🔒 isolamento de memoria', () => {
    it('user A retrieves ONLY their own memory — never another tenant or another user', async () => {
      const tenantA = await seedTenant(
        `mem-test-a-${randomUUID().slice(0, 8)}`,
      );
      const tenantB = await seedTenant(
        `mem-test-b-${randomUUID().slice(0, 8)}`,
      );
      const a = await signupOperator(tenantA);
      const a2 = await signupOperator(tenantA); // outro usuario, MESMO tenant
      const b = await signupOperator(tenantB);
      const projectA = await createProject(a.token);
      const projectB = await createProject(b.token);

      // Embeddings IDENTICOS de proposito: se houver vazamento, seria por
      // similaridade — o isolamento tem que barrar mesmo com match perfeito.
      await seedMemory(tenantA, projectA, a.userId, 'SEGREDO-DE-A');
      await seedMemory(tenantB, projectB, b.userId, 'SEGREDO-DE-B'); // cross-tenant
      await seedMemory(tenantA, projectA, a2.userId, 'SEGREDO-DE-OUTRO-USER'); // mesmo tenant+proj, outro user

      // A opta e envia uma mensagem — dispara o retrieval real.
      await request(app.getHttpServer())
        .put(`/projects/${projectA}/memory/consent`)
        .set('Authorization', auth(a.token))
        .send({ optedIn: true })
        .expect(200);
      const conv = await request(app.getHttpServer())
        .post(`/projects/${projectA}/conversations`)
        .set('Authorization', auth(a.token))
        .send({})
        .expect(201);
      const conversationId = (conv.body as { id: string }).id;

      gateway.requests.length = 0; // zera antes do envio
      await request(app.getHttpServer())
        .post(`/projects/${projectA}/conversations/${conversationId}/messages`)
        .set('Authorization', auth(a.token))
        .send({ content: 'do que voce lembra de mim?' })
        .expect(200);

      // A request de chat (stream) enviada ao gateway carrega o contexto de
      // memoria injetado. Deve conter SO a memoria de A.
      const chatReq = gateway.requests.find(
        (r) =>
          r.path.includes('/v1/chat/completions') && r.body.stream === true,
      );
      expect(chatReq).toBeDefined();
      const allContent = (chatReq!.body.messages ?? [])
        .map((m) => m.content)
        .join('\n');
      expect(allContent).toContain('SEGREDO-DE-A');
      expect(allContent).not.toContain('SEGREDO-DE-B'); // isolamento por tenant (RLS)
      expect(allContent).not.toContain('SEGREDO-DE-OUTRO-USER'); // isolamento por usuario
    });
  });

  describe('opt-out nao grava', () => {
    it('sending a message without consent persists no memory', async () => {
      const tenantId = await seedTenant(
        `mem-test-optout-${randomUUID().slice(0, 8)}`,
      );
      const { token, userId } = await signupOperator(tenantId);
      const projectId = await createProject(token);
      const conv = await request(app.getHttpServer())
        .post(`/projects/${projectId}/conversations`)
        .set('Authorization', auth(token))
        .send({})
        .expect(201);
      const conversationId = (conv.body as { id: string }).id;

      gateway.requests.length = 0;
      await request(app.getHttpServer())
        .post(`/projects/${projectId}/conversations/${conversationId}/messages`)
        .set('Authorization', auth(token))
        .send({ content: 'ola sem consentimento' })
        .expect(200);

      // sem opt-in: nenhum embedding de retrieval, nenhuma captura publicada.
      const embedReq = gateway.requests.find((r) =>
        r.path.includes('/v1/embeddings'),
      );
      expect(embedReq).toBeUndefined();

      // espera curta pra descartar qualquer escrita assincrona do worker.
      await new Promise((r) => setTimeout(r, 800));
      expect(await countMemories(userId)).toBe(0);
    });
  });

  describe('LGPD: export + delete', () => {
    it('exports the user memories and delete removes them for real', async () => {
      const tenantId = await seedTenant(
        `mem-test-lgpd-${randomUUID().slice(0, 8)}`,
      );
      const { token, userId } = await signupOperator(tenantId);
      const projectId = await createProject(token);
      await seedMemory(tenantId, projectId, userId, 'lembrete importante');

      const exported = await request(app.getHttpServer())
        .get(`/projects/${projectId}/memory/export`)
        .set('Authorization', auth(token))
        .expect(200);
      const rows = exported.body as Array<{ content: string }>;
      expect(rows).toHaveLength(1);
      expect(rows[0].content).toBe('lembrete importante');

      const deleted = await request(app.getHttpServer())
        .delete(`/projects/${projectId}/memory`)
        .set('Authorization', auth(token))
        .expect(200);
      expect(deleted.body).toEqual({ deleted: 1 });

      expect(await countMemories(userId)).toBe(0);
      const afterExport = await request(app.getHttpServer())
        .get(`/projects/${projectId}/memory/export`)
        .set('Authorization', auth(token))
        .expect(200);
      expect(afterExport.body).toEqual([]);
    });
  });
});
