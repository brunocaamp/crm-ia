import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApp } from '../src/app.config';
import { AppModule } from '../src/app.module';
import { Role } from '../src/authz/role';

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

jest.setTimeout(40000);

interface Tokens {
  accessToken: string;
  refreshToken: string;
}

describe('Folders (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let tenantA: string;
  let tenantB: string;
  const tokenByRole = new Map<Role, string>();
  let tokenB: string;

  async function cleanup(): Promise<void> {
    await admin.query(`DELETE FROM projects WHERE name LIKE 'folders-test-%'`);
    await admin.query(`DELETE FROM folders WHERE name LIKE 'folders-test-%'`);
    await admin.query(
      `DELETE FROM memberships WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'folders-test-%')`,
    );
    await admin.query(`DELETE FROM users WHERE email LIKE 'folders-test-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'folders-test-%'`);
  }

  async function tokenForRole(tenantId: string, role: Role): Promise<string> {
    const email = `folders-test-${role}-${randomUUID()}@example.com`;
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
    return (res.body as Tokens).accessToken;
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();

    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('Folders Test A', 'folders-test-a'), ('Folders Test B', 'folders-test-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seeded.rows[0].id, seeded.rows[1].id];

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();

    for (const role of [Role.USER, Role.OPERATOR, Role.MANAGER, Role.ADMIN]) {
      tokenByRole.set(role, await tokenForRole(tenantA, role));
    }
    tokenB = await tokenForRole(tenantB, Role.OPERATOR);
  });

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await app.close();
  });

  function auth(token: string): string {
    return `Bearer ${token}`;
  }

  describe('RBAC matrix', () => {
    it('list allowed for user', async () => {
      await request(app.getHttpServer())
        .get('/folders')
        .set('Authorization', auth(tokenByRole.get(Role.USER)!))
        .expect(200);
    });

    it('create denied for user (403)', async () => {
      await request(app.getHttpServer())
        .post('/folders')
        .set('Authorization', auth(tokenByRole.get(Role.USER)!))
        .send({ name: `folders-test-${randomUUID()}` })
        .expect(403);
    });

    it('create allowed for operator', async () => {
      await request(app.getHttpServer())
        .post('/folders')
        .set('Authorization', auth(tokenByRole.get(Role.OPERATOR)!))
        .send({ name: `folders-test-rbac-${randomUUID()}` })
        .expect(201);
    });
  });

  describe('nested tree + cycle prevention', () => {
    let rootId: string;
    let childId: string;

    it('creates a root folder', async () => {
      const res = await request(app.getHttpServer())
        .post('/folders')
        .set('Authorization', auth(tokenByRole.get(Role.OPERATOR)!))
        .send({ name: `folders-test-root-${randomUUID()}` })
        .expect(201);
      rootId = (res.body as { id: string }).id;
    });

    it('creates a nested folder under the root', async () => {
      const res = await request(app.getHttpServer())
        .post('/folders')
        .set('Authorization', auth(tokenByRole.get(Role.OPERATOR)!))
        .send({ name: `folders-test-child-${randomUUID()}`, parentId: rootId })
        .expect(201);
      childId = (res.body as { id: string }).id;
      expect((res.body as { parentId: string }).parentId).toBe(rootId);
    });

    it('rejects a folder becoming its own parent (400)', async () => {
      await request(app.getHttpServer())
        .patch(`/folders/${rootId}`)
        .set('Authorization', auth(tokenByRole.get(Role.MANAGER)!))
        .send({ parentId: rootId })
        .expect(400);
    });

    it('rejects moving a folder under its own descendant (400)', async () => {
      // rootId -> childId; mover rootId para dentro de childId cria ciclo
      await request(app.getHttpServer())
        .patch(`/folders/${rootId}`)
        .set('Authorization', auth(tokenByRole.get(Role.MANAGER)!))
        .send({ parentId: childId })
        .expect(400);
    });

    it('blocks deleting a non-empty folder (409)', async () => {
      await request(app.getHttpServer())
        .delete(`/folders/${rootId}`)
        .set('Authorization', auth(tokenByRole.get(Role.ADMIN)!))
        .expect(409);
    });

    it('blocks deleting a folder that still holds a project (409)', async () => {
      const projectRes = await request(app.getHttpServer())
        .post('/projects')
        .set('Authorization', auth(tokenByRole.get(Role.OPERATOR)!))
        .send({
          name: `folders-test-project-${randomUUID()}`,
          folderId: childId,
        })
        .expect(201);
      expect((projectRes.body as { folderId: string }).folderId).toBe(childId);

      await request(app.getHttpServer())
        .delete(`/folders/${childId}`)
        .set('Authorization', auth(tokenByRole.get(Role.ADMIN)!))
        .expect(409);
    });

    it('allows deleting once emptied (moved child out, project unfiled)', async () => {
      // move childId para a raiz (sai de dentro de rootId)
      await request(app.getHttpServer())
        .patch(`/folders/${childId}`)
        .set('Authorization', auth(tokenByRole.get(Role.MANAGER)!))
        .send({ parentId: null })
        .expect(200);

      // rootId agora nao tem mais subpastas
      await request(app.getHttpServer())
        .delete(`/folders/${rootId}`)
        .set('Authorization', auth(tokenByRole.get(Role.ADMIN)!))
        .expect(204);
    });
  });

  describe('tenant isolation', () => {
    it("tenant A cannot see/update/delete tenant B's folder", async () => {
      const created = await request(app.getHttpServer())
        .post('/folders')
        .set('Authorization', auth(tokenB))
        .send({ name: `folders-test-isolated-${randomUUID()}` })
        .expect(201);
      const foreignId = (created.body as { id: string }).id;

      const list = await request(app.getHttpServer())
        .get('/folders')
        .set('Authorization', auth(tokenByRole.get(Role.USER)!))
        .expect(200);
      const ids = (list.body as Array<{ id: string }>).map((f) => f.id);
      expect(ids).not.toContain(foreignId);

      await request(app.getHttpServer())
        .patch(`/folders/${foreignId}`)
        .set('Authorization', auth(tokenByRole.get(Role.MANAGER)!))
        .send({ name: 'hijack attempt' })
        .expect(404);

      await request(app.getHttpServer())
        .delete(`/folders/${foreignId}`)
        .set('Authorization', auth(tokenByRole.get(Role.ADMIN)!))
        .expect(404);
    });
  });
});
