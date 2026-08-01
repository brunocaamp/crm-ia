import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApp } from '../src/app.config';
import { AppModule } from '../src/app.module';
import { Role } from '../src/authz/role';
import { EVENT_BUS } from '../src/bus/event-bus.interface';

// Realtime do Kanban ponta a ponta (F3-T2): uma sessao move um card via HTTP e
// OUTRA sessao (conexao SSE em GET /kanban/stream) recebe kanban.card.moved em
// tempo real. Tambem cobre GET /tenants/current/members (seletor de responsavel)
// e o isolamento por tenant do stream (B nao recebe o evento de A).
//
// Boota o app com listen() de verdade (porta efemera) porque SSE precisa de um
// socket persistente — supertest/app.init() nao serve. O EVENT_BUS e um fake
// no-op: o fan-out de realtime NAO passa pelo bus (KanbanRealtimeService.emit vai
// direto ao Redis Pub/Sub), entao continua real (usa o REDIS_CLIENT).
//
// Requer Postgres + Redis de pe.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

jest.setTimeout(40000);

interface StreamEvent {
  type: string;
  eventId: string;
  payload: Record<string, unknown>;
}

// Abre uma conexao SSE e coleta os eventos `message` (ignora o heartbeat `ping`,
// que vem como `event: ping`). `waitFor` resolve quando um evento casa.
class SseSession {
  private buffer = '';
  private currentEventName = '';
  readonly events: StreamEvent[] = [];
  private readonly req: http.ClientRequest;
  private res?: http.IncomingMessage;

  constructor(port: number, token: string) {
    this.req = http.get(
      {
        host: '127.0.0.1',
        port,
        path: '/kanban/stream',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'text/event-stream',
        },
      },
      (res) => {
        this.res = res;
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => this.onChunk(chunk));
      },
    );
  }

  private onChunk(chunk: string): void {
    this.buffer += chunk;
    let sep: number;
    while ((sep = this.buffer.indexOf('\n\n')) !== -1) {
      const block = this.buffer.slice(0, sep);
      this.buffer = this.buffer.slice(sep + 2);
      this.parseBlock(block);
    }
  }

  private parseBlock(block: string): void {
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (eventName !== 'message' || dataLines.length === 0) {
      this.currentEventName = eventName;
      return;
    }
    try {
      this.events.push(JSON.parse(dataLines.join('\n')) as StreamEvent);
    } catch {
      // heartbeat/keepalive ou bloco parcial — ignora.
    }
  }

  async waitForType(type: string, timeoutMs = 5000): Promise<StreamEvent> {
    const start = Date.now();
    for (;;) {
      const found = this.events.find((e) => e.type === type);
      if (found) return found;
      if (Date.now() - start > timeoutMs) {
        throw new Error(`timeout esperando evento SSE ${type}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  // Espera a conexao estabelecer (headers recebidos) antes de disparar a acao.
  async ready(timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (!this.res) {
      if (Date.now() - start > timeoutMs) {
        throw new Error('timeout abrindo conexao SSE');
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  close(): void {
    this.req.destroy();
    this.res?.destroy();
  }
}

describe('Kanban realtime + members (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let port: number;
  let tenantA: string;
  let tenantB: string;
  let tokenA: string;
  let tokenB: string;
  let userAId: string;

  async function cleanup(): Promise<void> {
    await admin.query(
      `DELETE FROM boards WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'kanban-rt-%')`,
    );
    await admin.query(
      `DELETE FROM memberships WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'kanban-rt-%')`,
    );
    await admin.query(`DELETE FROM users WHERE email LIKE 'kanban-rt-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'kanban-rt-%'`);
  }

  async function member(
    tenantId: string,
    role: Role,
  ): Promise<{ token: string; userId: string }> {
    const email = `kanban-rt-${role}-${randomUUID()}@example.com`;
    await request(app.getHttpServer())
      .post('/auth/signup')
      .send({ tenantId, email, password: PASSWORD, name: `RT ${role}` })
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
    const { rows } = await admin.query<{ id: string }>(
      `SELECT id FROM users WHERE email = $1`,
      [email],
    );
    return {
      token: (res.body as { accessToken: string }).accessToken,
      userId: rows[0].id,
    };
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();

    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('Kanban RT A', 'kanban-rt-a'), ('Kanban RT B', 'kanban-rt-b')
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
    await app.listen(0);
    const server = app.getHttpServer() as http.Server;
    port = (server.address() as AddressInfo).port;

    const a = await member(tenantA, Role.OPERATOR);
    tokenA = a.token;
    userAId = a.userId;
    tokenB = (await member(tenantB, Role.OPERATOR)).token;
  });

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await app.close();
  });

  async function boardWithCard(): Promise<{
    boardId: string;
    fromColumn: string;
    toColumn: string;
    cardId: string;
  }> {
    const board = await request(app.getHttpServer())
      .post('/boards')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ name: `kanban-rt-board-${randomUUID()}` })
      .expect(201);
    const boardId = (board.body as { id: string }).id;
    const cols = await Promise.all(
      ['To Do', 'Done'].map((name) =>
        request(app.getHttpServer())
          .post(`/boards/${boardId}/columns`)
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ name })
          .expect(201),
      ),
    );
    const [fromColumn, toColumn] = cols.map(
      (c) => (c.body as { id: string }).id,
    );
    const card = await request(app.getHttpServer())
      .post(`/boards/${boardId}/cards`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ columnId: fromColumn, title: 'realtime task' })
      .expect(201);
    return {
      boardId,
      fromColumn,
      toColumn,
      cardId: (card.body as { id: string }).id,
    };
  }

  it('mover um card reflete numa outra sessao SSE em tempo real', async () => {
    const { boardId, fromColumn, toColumn, cardId } = await boardWithCard();

    // "Outra sessao" do tenant A ja escutando quando o card se move.
    const session = new SseSession(port, tokenA);
    await session.ready();
    // Sessao de outro tenant: prova o isolamento do stream.
    const intruder = new SseSession(port, tokenB);
    await intruder.ready();

    try {
      await request(app.getHttpServer())
        .post(`/boards/${boardId}/cards/${cardId}/move`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ columnId: toColumn, position: 0 })
        .expect(200);

      const moved = await session.waitForType('kanban.card.moved');
      expect(moved.payload).toMatchObject({
        boardId,
        cardId,
        fromColumnId: fromColumn,
        toColumnId: toColumn,
        position: 0,
      });

      // 🔒 O tenant B nunca viu o evento de A.
      expect(intruder.events).toHaveLength(0);
    } finally {
      session.close();
      intruder.close();
    }
  });

  it('GET /tenants/current/members lista os membros do tenant, escopado', async () => {
    const res = await request(app.getHttpServer())
      .get('/tenants/current/members')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);

    const members = res.body as Array<{
      userId: string;
      name: string;
      email: string;
      role: string;
    }>;
    const ids = members.map((m) => m.userId);
    expect(ids).toContain(userAId);
    // Nenhum membro do tenant B vaza para a lista de A.
    for (const m of members) {
      expect(m.email.startsWith('kanban-rt-')).toBe(true);
      expect(m.email).toContain('operator');
    }
  });

  it('SSE exige autenticacao (401 sem token)', async () => {
    await new Promise<void>((resolve, reject) => {
      const req = http.get(
        { host: '127.0.0.1', port, path: '/kanban/stream' },
        (res) => {
          expect(res.statusCode).toBe(401);
          res.destroy();
          resolve();
        },
      );
      req.on('error', reject);
    });
  });
});
