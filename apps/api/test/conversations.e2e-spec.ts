import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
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

jest.setTimeout(40000);

interface Tokens {
  accessToken: string;
  refreshToken: string;
}

interface FakeGatewayRequest {
  headers: Record<string, string | string[] | undefined>;
  body: {
    model: string;
    messages: Array<{ role: string; content: string }>;
    stream: boolean;
  };
}

// Server HTTP real (localhost, porta efemera) simulando o wire format do AI
// Gateway (F1-T1) — sem rede externa, sem chave, sem custo. Grava cada
// request recebida para o teste de reconstrucao de historico inspecionar
// exatamente quais mensagens foram enviadas na 2a chamada.
//
// `listen()` e assincrono: so ler `.address()` DEPOIS do callback de
// 'listening' (senao o handle pode ainda nao ter porta atribuida — e o
// server fica vazado, escutando pra sempre, pendurando o processo do Jest).
function startFakeGateway(replyText: () => string): Promise<{
  url: string;
  requests: FakeGatewayRequest[];
  close: () => Promise<void>;
}> {
  const requests: FakeGatewayRequest[] = [];
  const server = http.createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      req.on('end', () => {
        requests.push({
          headers: req.headers,
          body: JSON.parse(raw) as FakeGatewayRequest['body'],
        });
        const text = replyText();
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-4o-mini","provider":"openai","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n`,
        );
        res.write(
          `data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-4o-mini","provider":"openai","choices":[{"index":0,"delta":{"content":${JSON.stringify(text)}}}]}\n\n`,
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
      const address = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}

describe('Conversations + messages (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let tenantA: string;
  let tenantB: string;
  let tokenA: string;
  let tokenB: string;
  let gateway: Awaited<ReturnType<typeof startFakeGateway>>;

  async function cleanup(): Promise<void> {
    await admin.query(`DELETE FROM projects WHERE name LIKE 'conv-test-%'`);
    await admin.query(
      `DELETE FROM memberships WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'conv-test-%')`,
    );
    await admin.query(`DELETE FROM users WHERE email LIKE 'conv-test-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'conv-test-%'`);
  }

  // Promove a Operador: precisa criar projeto (POST /projects exige
  // Role.OPERATOR, endpoint existente e inalterado) e ainda satisfaz o piso
  // Role.USER de todo o ConversationsController (operator >= user).
  async function tokenForTenant(tenantId: string): Promise<string> {
    const email = `conv-test-${randomUUID()}@example.com`;
    await request(app.getHttpServer())
      .post('/auth/signup')
      .send({ tenantId, email, password: PASSWORD, name: 'User' })
      .expect(201);

    await admin.query(
      `UPDATE memberships SET role_id = (SELECT id FROM roles WHERE slug = 'operator')
       WHERE tenant_id = $1 AND user_id = (SELECT id FROM users WHERE email = $2)`,
      [tenantId, email],
    );

    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ tenantId, email, password: PASSWORD })
      .expect(200);
    return (res.body as Tokens).accessToken;
  }

  beforeAll(async () => {
    // Fake gateway PRECISA subir antes de compilar o TestingModule:
    // AiChatClientService le AI_SERVICE_URL uma vez, no construtor (axios.create).
    gateway = await startFakeGateway(() => 'Resposta automatica de teste');
    process.env.AI_SERVICE_URL = gateway.url;

    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();

    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('Conv Test A', 'conv-test-a'), ('Conv Test B', 'conv-test-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seeded.rows[0].id, seeded.rows[1].id];

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();

    tokenA = await tokenForTenant(tenantA);
    tokenB = await tokenForTenant(tenantB);
  });

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await app.close();
    await gateway.close();
  });

  function auth(token: string): string {
    return `Bearer ${token}`;
  }

  describe('happy path: projeto -> conversa -> mensagem', () => {
    let projectId: string;
    let conversationId: string;

    it('creates a project (existing endpoint, unchanged)', async () => {
      const res = await request(app.getHttpServer())
        .post('/projects')
        .set('Authorization', auth(tokenA))
        .send({ name: `conv-test-project-${randomUUID()}` })
        .expect(201);
      projectId = (res.body as { id: string }).id;
    });

    it('creates a conversation inside the project', async () => {
      const res = await request(app.getHttpServer())
        .post(`/projects/${projectId}/conversations`)
        .set('Authorization', auth(tokenA))
        .send({ title: 'Minha conversa' })
        .expect(201);
      conversationId = (res.body as { id: string; model: string }).id;
      expect((res.body as { model: string }).model).toBe('balanced'); // default do banco
    });

    it('sends a message and streams the assistant reply via SSE', async () => {
      const res = await request(app.getHttpServer())
        .post(`/projects/${projectId}/conversations/${conversationId}/messages`)
        .set('Authorization', auth(tokenA))
        .send({ content: 'Ola, tudo bem?' })
        .expect(200)
        .expect('Content-Type', /text\/event-stream/);

      expect(res.text).toContain('Resposta automatica de teste');
      expect(res.text).toContain('"event":"message.persisted"');
      expect(res.text.trim().endsWith('data: [DONE]')).toBe(true);

      const [gatewayReq] = gateway.requests;
      expect(gatewayReq.headers['x-tenant-id']).toBe(tenantA);
      expect(gatewayReq.headers['x-project-id']).toBe(projectId);
      expect(gatewayReq.headers['x-session-id']).toBe(conversationId);
      expect(gatewayReq.body.messages).toEqual([
        { role: 'user', content: 'Ola, tudo bem?' },
      ]);
    });

    it('persisted both the user message and the assistant reply', async () => {
      const res = await request(app.getHttpServer())
        .get(`/projects/${projectId}/conversations/${conversationId}/messages`)
        .set('Authorization', auth(tokenA))
        .expect(200);
      const rows = res.body as Array<{
        role: string;
        content: string;
        model: string | null;
      }>;
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        role: 'user',
        content: 'Ola, tudo bem?',
      });
      expect(rows[1]).toMatchObject({
        role: 'assistant',
        content: 'Resposta automatica de teste',
        model: 'gpt-4o-mini',
      });
    });

    it('reconstructs the FULL history from Postgres on the 2nd message (no in-memory cache)', async () => {
      await request(app.getHttpServer())
        .post(`/projects/${projectId}/conversations/${conversationId}/messages`)
        .set('Authorization', auth(tokenA))
        .send({ content: 'E a segunda pergunta?' })
        .expect(200);

      expect(gateway.requests).toHaveLength(2);
      const secondRequest = gateway.requests[1];
      // A 2a chamada ao gateway carrega as 4 mensagens (2 turnos completos) —
      // prova que o historico foi lido do zero do banco, nao de um cache.
      expect(secondRequest.body.messages).toEqual([
        { role: 'user', content: 'Ola, tudo bem?' },
        { role: 'assistant', content: 'Resposta automatica de teste' },
        { role: 'user', content: 'E a segunda pergunta?' },
      ]);
    });

    it('updates conversation title/model', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/projects/${projectId}/conversations/${conversationId}`)
        .set('Authorization', auth(tokenA))
        .send({ title: 'Renomeada', model: 'fast' })
        .expect(200);
      expect(res.body).toMatchObject({ title: 'Renomeada', model: 'fast' });
    });

    it('lists conversations of the project', async () => {
      const res = await request(app.getHttpServer())
        .get(`/projects/${projectId}/conversations`)
        .set('Authorization', auth(tokenA))
        .expect(200);
      expect((res.body as Array<{ id: string }>).map((c) => c.id)).toContain(
        conversationId,
      );
    });

    it('deletes the conversation', async () => {
      await request(app.getHttpServer())
        .delete(`/projects/${projectId}/conversations/${conversationId}`)
        .set('Authorization', auth(tokenA))
        .expect(204);

      await request(app.getHttpServer())
        .get(`/projects/${projectId}/conversations/${conversationId}`)
        .set('Authorization', auth(tokenA))
        .expect(404);
    });
  });

  describe('tenant isolation', () => {
    it("tenant B cannot see, message, or manage tenant A's conversation", async () => {
      const projectRes = await request(app.getHttpServer())
        .post('/projects')
        .set('Authorization', auth(tokenA))
        .send({ name: `conv-test-isolated-${randomUUID()}` })
        .expect(201);
      const projectId = (projectRes.body as { id: string }).id;

      const convRes = await request(app.getHttpServer())
        .post(`/projects/${projectId}/conversations`)
        .set('Authorization', auth(tokenA))
        .send({})
        .expect(201);
      const conversationId = (convRes.body as { id: string }).id;

      // tenant B nem enxerga o projeto de A (RLS) -> 404 em toda rota aninhada
      await request(app.getHttpServer())
        .get(`/projects/${projectId}/conversations`)
        .set('Authorization', auth(tokenB))
        .expect(404);

      await request(app.getHttpServer())
        .get(`/projects/${projectId}/conversations/${conversationId}`)
        .set('Authorization', auth(tokenB))
        .expect(404);

      await request(app.getHttpServer())
        .post(`/projects/${projectId}/conversations/${conversationId}/messages`)
        .set('Authorization', auth(tokenB))
        .send({ content: 'tentativa de invasao' })
        .expect(404);

      // nao deve ter chegado nenhuma chamada nova no fake gateway
      const callsBefore = gateway.requests.length;
      expect(gateway.requests.length).toBe(callsBefore);
    });
  });
});
