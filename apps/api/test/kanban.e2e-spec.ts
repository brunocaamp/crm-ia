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

// CRUD + reordenacao + emissao de eventos + RBAC do Kanban (F3-T1).
//
// O event bus e substituido por um fake que CAPTURA os envelopes publicados
// (`.overrideProvider(EVENT_BUS)`) — assim os testes assertam a emissao de forma
// deterministica sem depender do Redis, e os consumers de outros modulos
// (memory/etl) recebem um subscribe no-op. Isolamento por tenant fica no
// arquivo kanban.isolation.e2e-spec.ts.
//
// Requer Postgres de pe + migrations aplicadas.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

jest.setTimeout(40000);

interface Tokens {
  accessToken: string;
  refreshToken: string;
}

interface Member {
  token: string;
  userId: string;
}

interface CapturedEvent {
  topic: string;
  envelope: EventEnvelope<Record<string, unknown>>;
}

describe('Kanban (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let tenantA: string;
  let tenantB: string;
  const memberByRole = new Map<Role, Member>();
  let memberB: Member;
  const events: CapturedEvent[] = [];

  async function cleanup(): Promise<void> {
    await admin.query(
      `DELETE FROM boards WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'kanban-test-%')`,
    );
    await admin.query(
      `DELETE FROM memberships WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'kanban-test-%')`,
    );
    await admin.query(`DELETE FROM users WHERE email LIKE 'kanban-test-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'kanban-test-%'`);
  }

  async function member(tenantId: string, role: Role): Promise<Member> {
    const email = `kanban-test-${role}-${randomUUID()}@example.com`;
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
    const { rows } = await admin.query<{ id: string }>(
      `SELECT id FROM users WHERE email = $1`,
      [email],
    );
    return { token: (res.body as Tokens).accessToken, userId: rows[0].id };
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();

    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('Kanban Test A', 'kanban-test-a'), ('Kanban Test B', 'kanban-test-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seeded.rows[0].id, seeded.rows[1].id];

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

    for (const role of [Role.USER, Role.OPERATOR, Role.MANAGER, Role.ADMIN]) {
      memberByRole.set(role, await member(tenantA, role));
    }
    memberB = await member(tenantB, Role.OPERATOR);
  });

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await app.close();
  });

  function auth(role: Role): string {
    return `Bearer ${memberByRole.get(role)!.token}`;
  }

  // Eventos capturados de um tipo cujo payload casa com o predicado.
  function eventsOf(
    type: string,
    match: (p: Record<string, unknown>) => boolean = () => true,
  ): CapturedEvent[] {
    return events.filter((e) => e.topic === type && match(e.envelope.payload));
  }

  // Cria um board com uma coluna e devolve seus ids (helper de setup).
  async function boardWithColumn(): Promise<{
    boardId: string;
    columnId: string;
  }> {
    const board = await request(app.getHttpServer())
      .post('/boards')
      .set('Authorization', auth(Role.OPERATOR))
      .send({ name: `kanban-test-board-${randomUUID()}` })
      .expect(201);
    const boardId = (board.body as { id: string }).id;
    const column = await request(app.getHttpServer())
      .post(`/boards/${boardId}/columns`)
      .set('Authorization', auth(Role.OPERATOR))
      .send({ name: 'To Do' })
      .expect(201);
    return { boardId, columnId: (column.body as { id: string }).id };
  }

  describe('RBAC matrix', () => {
    it('board: user cannot create (403), operator can (201)', async () => {
      await request(app.getHttpServer())
        .post('/boards')
        .set('Authorization', auth(Role.USER))
        .send({ name: `kanban-test-rbac-${randomUUID()}` })
        .expect(403);
      await request(app.getHttpServer())
        .post('/boards')
        .set('Authorization', auth(Role.OPERATOR))
        .send({ name: `kanban-test-rbac-${randomUUID()}` })
        .expect(201);
    });

    it('board: operator cannot update (403), manager can; manager cannot delete (403), admin can', async () => {
      const res = await request(app.getHttpServer())
        .post('/boards')
        .set('Authorization', auth(Role.OPERATOR))
        .send({ name: `kanban-test-rbac-${randomUUID()}` })
        .expect(201);
      const id = (res.body as { id: string }).id;

      await request(app.getHttpServer())
        .patch(`/boards/${id}`)
        .set('Authorization', auth(Role.OPERATOR))
        .send({ name: 'nope' })
        .expect(403);
      await request(app.getHttpServer())
        .patch(`/boards/${id}`)
        .set('Authorization', auth(Role.MANAGER))
        .send({ name: 'renamed' })
        .expect(200);
      await request(app.getHttpServer())
        .delete(`/boards/${id}`)
        .set('Authorization', auth(Role.MANAGER))
        .expect(403);
      await request(app.getHttpServer())
        .delete(`/boards/${id}`)
        .set('Authorization', auth(Role.ADMIN))
        .expect(204);
    });

    it('card: plain user can create/move (working entity)', async () => {
      const { boardId, columnId } = await boardWithColumn();
      await request(app.getHttpServer())
        .post(`/boards/${boardId}/cards`)
        .set('Authorization', auth(Role.USER))
        .send({ columnId, title: 'user task' })
        .expect(201);
    });
  });

  describe('board CRUD + nested read', () => {
    it('creates, reads nested, lists and updates a board', async () => {
      const created = await request(app.getHttpServer())
        .post('/boards')
        .set('Authorization', auth(Role.OPERATOR))
        .send({ name: `kanban-test-crud-${randomUUID()}`, description: 'x' })
        .expect(201);
      const boardId = (created.body as { id: string }).id;
      expect(
        eventsOf('kanban.board.created', (p) => p.boardId === boardId),
      ).toHaveLength(1);

      const detail = await request(app.getHttpServer())
        .get(`/boards/${boardId}`)
        .set('Authorization', auth(Role.USER))
        .expect(200);
      expect((detail.body as { columns: unknown[] }).columns).toEqual([]);

      const list = await request(app.getHttpServer())
        .get('/boards')
        .set('Authorization', auth(Role.USER))
        .expect(200);
      expect((list.body as Array<{ id: string }>).map((b) => b.id)).toContain(
        boardId,
      );

      await request(app.getHttpServer())
        .patch(`/boards/${boardId}`)
        .set('Authorization', auth(Role.MANAGER))
        .send({ name: 'renamed board' })
        .expect(200);
      expect(
        eventsOf('kanban.board.updated', (p) => p.boardId === boardId),
      ).toHaveLength(1);
    });

    it('returns 404 for a missing board', async () => {
      await request(app.getHttpServer())
        .get(`/boards/${randomUUID()}`)
        .set('Authorization', auth(Role.USER))
        .expect(404);
    });
  });

  describe('columns: create, reorder, delete', () => {
    it('appends columns with contiguous positions', async () => {
      const board = await request(app.getHttpServer())
        .post('/boards')
        .set('Authorization', auth(Role.OPERATOR))
        .send({ name: `kanban-test-cols-${randomUUID()}` })
        .expect(201);
      const boardId = (board.body as { id: string }).id;

      const names = ['To Do', 'Doing', 'Done'];
      const columnIds: string[] = [];
      for (const name of names) {
        const res = await request(app.getHttpServer())
          .post(`/boards/${boardId}/columns`)
          .set('Authorization', auth(Role.OPERATOR))
          .send({ name })
          .expect(201);
        columnIds.push((res.body as { id: string }).id);
      }

      const detail = await request(app.getHttpServer())
        .get(`/boards/${boardId}`)
        .set('Authorization', auth(Role.USER))
        .expect(200);
      const cols = (detail.body as { columns: Array<{ position: number }> })
        .columns;
      expect(cols.map((c) => c.position)).toEqual([0, 1, 2]);

      // Move a ultima coluna (Done, pos 2) para o topo (pos 0).
      await request(app.getHttpServer())
        .patch(`/boards/${boardId}/columns/${columnIds[2]}`)
        .set('Authorization', auth(Role.MANAGER))
        .send({ position: 0 })
        .expect(200);

      const after = await request(app.getHttpServer())
        .get(`/boards/${boardId}`)
        .set('Authorization', auth(Role.USER))
        .expect(200);
      const ordered = (
        after.body as { columns: Array<{ id: string; position: number }> }
      ).columns;
      expect(ordered.map((c) => c.id)).toEqual([
        columnIds[2],
        columnIds[0],
        columnIds[1],
      ]);
      expect(ordered.map((c) => c.position)).toEqual([0, 1, 2]);
    });

    it('blocks deleting a non-empty column (409), allows once emptied', async () => {
      const { boardId, columnId } = await boardWithColumn();
      const card = await request(app.getHttpServer())
        .post(`/boards/${boardId}/cards`)
        .set('Authorization', auth(Role.USER))
        .send({ columnId, title: 'blocker' })
        .expect(201);
      const cardId = (card.body as { id: string }).id;

      await request(app.getHttpServer())
        .delete(`/boards/${boardId}/columns/${columnId}`)
        .set('Authorization', auth(Role.ADMIN))
        .expect(409);

      await request(app.getHttpServer())
        .delete(`/boards/${boardId}/cards/${cardId}`)
        .set('Authorization', auth(Role.USER))
        .expect(204);
      await request(app.getHttpServer())
        .delete(`/boards/${boardId}/columns/${columnId}`)
        .set('Authorization', auth(Role.ADMIN))
        .expect(204);
    });
  });

  describe('cards: create, update, move (persist order), delete', () => {
    it('appends cards, updates fields, assigns a tenant member', async () => {
      const { boardId, columnId } = await boardWithColumn();

      const positions: number[] = [];
      const cardIds: string[] = [];
      for (const title of ['a', 'b', 'c']) {
        const res = await request(app.getHttpServer())
          .post(`/boards/${boardId}/cards`)
          .set('Authorization', auth(Role.USER))
          .send({ columnId, title })
          .expect(201);
        positions.push((res.body as { position: number }).position);
        cardIds.push((res.body as { id: string }).id);
      }
      expect(positions).toEqual([0, 1, 2]);
      expect(
        eventsOf('kanban.card.created', (p) => p.cardId === cardIds[0]),
      ).toHaveLength(1);

      const updated = await request(app.getHttpServer())
        .patch(`/boards/${boardId}/cards/${cardIds[0]}`)
        .set('Authorization', auth(Role.USER))
        .send({
          priority: 'high',
          labels: ['bug', 'urgent'],
          assigneeId: memberByRole.get(Role.MANAGER)!.userId,
          dueDate: '2026-08-15T00:00:00.000Z',
        })
        .expect(200);
      const body = updated.body as {
        priority: string;
        labels: string[];
        assigneeId: string;
      };
      expect(body.priority).toBe('high');
      expect(body.labels).toEqual(['bug', 'urgent']);
      expect(body.assigneeId).toBe(memberByRole.get(Role.MANAGER)!.userId);
      expect(
        eventsOf('kanban.card.updated', (p) => p.cardId === cardIds[0]),
      ).toHaveLength(1);
    });

    it('rejects assigning a card to a non-member (400)', async () => {
      const { boardId, columnId } = await boardWithColumn();
      const card = await request(app.getHttpServer())
        .post(`/boards/${boardId}/cards`)
        .set('Authorization', auth(Role.USER))
        .send({ columnId, title: 'x' })
        .expect(201);
      await request(app.getHttpServer())
        .patch(`/boards/${boardId}/cards/${(card.body as { id: string }).id}`)
        .set('Authorization', auth(Role.USER))
        .send({ assigneeId: memberB.userId })
        .expect(400);
    });

    it('reorders within a column and persists', async () => {
      const { boardId, columnId } = await boardWithColumn();
      const ids: string[] = [];
      for (const title of ['k0', 'k1', 'k2']) {
        const res = await request(app.getHttpServer())
          .post(`/boards/${boardId}/cards`)
          .set('Authorization', auth(Role.USER))
          .send({ columnId, title })
          .expect(201);
        ids.push((res.body as { id: string }).id);
      }

      // Move k0 para o fim (pos 2) -> ordem [k1, k2, k0].
      await request(app.getHttpServer())
        .post(`/boards/${boardId}/cards/${ids[0]}/move`)
        .set('Authorization', auth(Role.USER))
        .send({ columnId, position: 2 })
        .expect(200);

      const detail = await request(app.getHttpServer())
        .get(`/boards/${boardId}`)
        .set('Authorization', auth(Role.USER))
        .expect(200);
      const col = (
        detail.body as {
          columns: Array<{ id: string; cards: Array<{ id: string }> }>;
        }
      ).columns.find((c) => c.id === columnId)!;
      expect(col.cards.map((c) => c.id)).toEqual([ids[1], ids[2], ids[0]]);

      const moved = eventsOf('kanban.card.moved', (p) => p.cardId === ids[0]);
      expect(moved).toHaveLength(1);
      expect(moved[0].envelope.payload).toMatchObject({
        fromColumnId: columnId,
        toColumnId: columnId,
        position: 2,
      });
    });

    it('moves a card across columns, compacting the source and emitting the transition', async () => {
      const board = await request(app.getHttpServer())
        .post('/boards')
        .set('Authorization', auth(Role.OPERATOR))
        .send({ name: `kanban-test-move-${randomUUID()}` })
        .expect(201);
      const boardId = (board.body as { id: string }).id;
      const colIds: string[] = [];
      for (const name of ['Src', 'Dst']) {
        const res = await request(app.getHttpServer())
          .post(`/boards/${boardId}/columns`)
          .set('Authorization', auth(Role.OPERATOR))
          .send({ name })
          .expect(201);
        colIds.push((res.body as { id: string }).id);
      }
      const [srcCol, dstCol] = colIds;

      const ids: string[] = [];
      for (const title of ['s0', 's1', 's2']) {
        const res = await request(app.getHttpServer())
          .post(`/boards/${boardId}/cards`)
          .set('Authorization', auth(Role.USER))
          .send({ columnId: srcCol, title })
          .expect(201);
        ids.push((res.body as { id: string }).id);
      }

      // Move s1 para o topo da coluna destino.
      const movedCard = await request(app.getHttpServer())
        .post(`/boards/${boardId}/cards/${ids[1]}/move`)
        .set('Authorization', auth(Role.USER))
        .send({ columnId: dstCol, position: 0 })
        .expect(200);
      expect((movedCard.body as { columnId: string }).columnId).toBe(dstCol);
      expect((movedCard.body as { position: number }).position).toBe(0);

      const detail = await request(app.getHttpServer())
        .get(`/boards/${boardId}`)
        .set('Authorization', auth(Role.USER))
        .expect(200);
      const cols = (
        detail.body as {
          columns: Array<{
            id: string;
            cards: Array<{ id: string; position: number }>;
          }>;
        }
      ).columns;
      const src = cols.find((c) => c.id === srcCol)!;
      const dst = cols.find((c) => c.id === dstCol)!;
      // Origem compactada: [s0, s2] em 0,1.
      expect(src.cards.map((c) => c.id)).toEqual([ids[0], ids[2]]);
      expect(src.cards.map((c) => c.position)).toEqual([0, 1]);
      // Destino: [s1] em 0.
      expect(dst.cards.map((c) => c.id)).toEqual([ids[1]]);

      const moved = eventsOf('kanban.card.moved', (p) => p.cardId === ids[1]);
      expect(moved[moved.length - 1].envelope.payload).toMatchObject({
        fromColumnId: srcCol,
        toColumnId: dstCol,
        position: 0,
      });
    });

    it('deletes a card, compacts the column, and emits the event', async () => {
      const { boardId, columnId } = await boardWithColumn();
      const ids: string[] = [];
      for (const title of ['d0', 'd1']) {
        const res = await request(app.getHttpServer())
          .post(`/boards/${boardId}/cards`)
          .set('Authorization', auth(Role.USER))
          .send({ columnId, title })
          .expect(201);
        ids.push((res.body as { id: string }).id);
      }

      await request(app.getHttpServer())
        .delete(`/boards/${boardId}/cards/${ids[0]}`)
        .set('Authorization', auth(Role.USER))
        .expect(204);
      expect(
        eventsOf('kanban.card.deleted', (p) => p.cardId === ids[0]),
      ).toHaveLength(1);

      const detail = await request(app.getHttpServer())
        .get(`/boards/${boardId}`)
        .set('Authorization', auth(Role.USER))
        .expect(200);
      const col = (
        detail.body as {
          columns: Array<{
            id: string;
            cards: Array<{ id: string; position: number }>;
          }>;
        }
      ).columns.find((c) => c.id === columnId)!;
      expect(col.cards.map((c) => c.id)).toEqual([ids[1]]);
      expect(col.cards.map((c) => c.position)).toEqual([0]);
    });
  });
});
