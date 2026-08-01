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
import { EVENT_BUS } from '../src/bus/event-bus.interface';
import { boardColumns, boards, cards } from '../src/db/schema';
import { TenantDbService } from '../src/db/tenant-db.service';

// Isolamento por tenant do Kanban (F3-T1), em duas camadas:
//  1) HTTP: o tenant A recebe 404 ao tocar board/coluna/card do B.
//  2) DADOS: SELECT na tabela CRUA sob `withTenant`, SEM WHERE de tenant — quem
//     precisa filtrar e a RLS (mesma regra da etl/metrics isolation). Passar por
//     um metodo de servico que ja filtra esconderia a policy ausente.
//
// Requer Postgres de pe + migrations.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const APP_DATABASE_URL =
  process.env.APP_DATABASE_URL ??
  'postgresql://app_user:app-change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

jest.setTimeout(40000);

interface Tokens {
  accessToken: string;
  refreshToken: string;
}

interface Fixture {
  boardId: string;
  columnId: string;
  cardId: string;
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

describe('Kanban — isolamento por tenant (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let appPool: Pool;
  let tenantDb: TenantDbService;
  let tenantA: string;
  let tenantB: string;
  let tokenA: string;
  let fixtureA: Fixture;
  let fixtureB: Fixture;

  async function cleanup(): Promise<void> {
    await admin.query(
      `DELETE FROM boards WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'kanban-iso-%')`,
    );
    await admin.query(
      `DELETE FROM memberships WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'kanban-iso-%')`,
    );
    await admin.query(`DELETE FROM users WHERE email LIKE 'kanban-iso-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'kanban-iso-%'`);
  }

  async function tokenFor(tenantId: string): Promise<string> {
    const email = `kanban-iso-${randomUUID()}@example.com`;
    await request(app.getHttpServer())
      .post('/auth/signup')
      .send({ tenantId, email, password: PASSWORD, name: 'Iso' })
      .expect(201);
    // signup entra como 'user'; sobe para admin de proposito: com o teto maximo
    // de RBAC, a UNICA coisa que barra o A de tocar o board do B e o isolamento
    // por tenant (404) — nao um 403 de papel insuficiente, que mascararia a
    // fronteira que este arquivo existe para provar.
    await admin.query(
      `UPDATE memberships SET role_id = (SELECT id FROM roles WHERE slug = 'admin')
       WHERE tenant_id = $1 AND user_id = (SELECT id FROM users WHERE email = $2)`,
      [tenantId, email],
    );
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ tenantId, email, password: PASSWORD })
      .expect(200);
    return (res.body as Tokens).accessToken;
  }

  async function seedFixture(token: string): Promise<Fixture> {
    const board = await request(app.getHttpServer())
      .post('/boards')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: `kanban-iso-board-${randomUUID()}` })
      .expect(201);
    const boardId = (board.body as { id: string }).id;
    const column = await request(app.getHttpServer())
      .post(`/boards/${boardId}/columns`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'To Do' })
      .expect(201);
    const columnId = (column.body as { id: string }).id;
    const card = await request(app.getHttpServer())
      .post(`/boards/${boardId}/cards`)
      .set('Authorization', `Bearer ${token}`)
      .send({ columnId, title: 'secret task' })
      .expect(201);
    return { boardId, columnId, cardId: (card.body as { id: string }).id };
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    appPool = new Pool({ connectionString: APP_DATABASE_URL });
    tenantDb = new TenantDbService();
    await cleanup();

    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('Kanban Iso A', 'kanban-iso-a'), ('Kanban Iso B', 'kanban-iso-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seeded.rows[0].id, seeded.rows[1].id];

    const fakeBus = {
      publish: (_topic: string, _envelope: EventEnvelope<unknown>) =>
        Promise.resolve(),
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

    tokenA = await tokenFor(tenantA);
    const tokenB = await tokenFor(tenantB);
    fixtureA = await seedFixture(tokenA);
    fixtureB = await seedFixture(tokenB);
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

  it('A nao ve o board do B na listagem, e recebe 404 ao le-lo direto', async () => {
    const list = await request(app.getHttpServer())
      .get('/boards')
      .set('Authorization', asA())
      .expect(200);
    const ids = (list.body as Array<{ id: string }>).map((b) => b.id);
    expect(ids).toContain(fixtureA.boardId);
    expect(ids).not.toContain(fixtureB.boardId);

    await request(app.getHttpServer())
      .get(`/boards/${fixtureB.boardId}`)
      .set('Authorization', asA())
      .expect(404);
  });

  it('A nao atualiza nem apaga o board do B (404)', async () => {
    await request(app.getHttpServer())
      .patch(`/boards/${fixtureB.boardId}`)
      .set('Authorization', asA())
      .send({ name: 'hijack' })
      .expect(404);
    await request(app.getHttpServer())
      .delete(`/boards/${fixtureB.boardId}`)
      .set('Authorization', asA())
      .expect(404);
  });

  it('A nao cria/move card no board do B (404)', async () => {
    await request(app.getHttpServer())
      .post(`/boards/${fixtureB.boardId}/cards`)
      .set('Authorization', asA())
      .send({ columnId: fixtureB.columnId, title: 'intruder' })
      .expect(404);
    await request(app.getHttpServer())
      .post(`/boards/${fixtureB.boardId}/cards/${fixtureB.cardId}/move`)
      .set('Authorization', asA())
      .send({ columnId: fixtureB.columnId, position: 0 })
      .expect(404);
  });

  // --- Camada de dados (RLS na tabela crua) ---

  it('os boards/colunas/cards do B sao invisiveis para o A num SELECT sem WHERE', async () => {
    const aBoards = await tenantDb.withTenant(tenantA, (tx) =>
      tx.select().from(boards),
    );
    const aColumns = await tenantDb.withTenant(tenantA, (tx) =>
      tx.select().from(boardColumns),
    );
    const aCards = await tenantDb.withTenant(tenantA, (tx) =>
      tx.select().from(cards),
    );
    expect(aBoards.map((b) => b.id)).toContain(fixtureA.boardId);
    expect(aBoards.map((b) => b.id)).not.toContain(fixtureB.boardId);
    expect(aColumns.map((c) => c.id)).not.toContain(fixtureB.columnId);
    expect(aCards.map((c) => c.id)).not.toContain(fixtureB.cardId);
  });

  it('sem contexto de tenant, o app_user le zero boards/cards (fail-closed)', async () => {
    expect((await appPool.query('SELECT * FROM boards')).rows).toHaveLength(0);
    expect((await appPool.query('SELECT * FROM cards')).rows).toHaveLength(0);
  });

  it('WITH CHECK: A nao consegue gravar board carimbado com o tenant do B', async () => {
    await expectRejection(
      tenantDb.withTenant(tenantA, (tx) =>
        tx.insert(boards).values({
          tenantId: tenantB, // <- o ponto do teste
          name: 'cross-tenant',
        }),
      ),
      /row-level security/i,
    );
  });
});
