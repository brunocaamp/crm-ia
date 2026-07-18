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
const ALL_ROLES = [Role.ADMIN, Role.MANAGER, Role.OPERATOR, Role.USER];

jest.setTimeout(40000);

interface Tokens {
  accessToken: string;
  refreshToken: string;
}

describe('RBAC + tenant context (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let tenantA: string;
  let tenantB: string;
  const tokenByRole = new Map<Role, string>();
  let projectAId: string;
  let projectBId: string;

  async function cleanup(): Promise<void> {
    await admin.query(`DELETE FROM projects WHERE name LIKE 'rbac-%'`);
    await admin.query(
      `DELETE FROM memberships WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'rbac-test-%')`,
    );
    await admin.query(`DELETE FROM users WHERE email LIKE 'rbac-test-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'rbac-test-%'`);
  }

  // Signup (sempre papel 'user'), promove via admin pool ao papel desejado, e
  // faz login — o token sai com o papel fresco resolvido do banco.
  async function tokenForRole(role: Role): Promise<string> {
    const email = `rbac-test-${role}-${randomUUID()}@example.com`;
    await request(app.getHttpServer())
      .post('/auth/signup')
      .send({
        tenantId: tenantA,
        email,
        password: PASSWORD,
        name: `User ${role}`,
      })
      .expect(201);

    await admin.query(
      `UPDATE memberships SET role_id = (SELECT id FROM roles WHERE slug = $1)
       WHERE tenant_id = $2 AND user_id = (SELECT id FROM users WHERE email = $3)`,
      [role, tenantA, email],
    );

    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ tenantId: tenantA, email, password: PASSWORD })
      .expect(200);
    return (res.body as Tokens).accessToken;
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();

    const seededTenants = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('RBAC Test A', 'rbac-test-a'), ('RBAC Test B', 'rbac-test-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seededTenants.rows[0].id, seededTenants.rows[1].id];

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();

    for (const role of ALL_ROLES) {
      tokenByRole.set(role, await tokenForRole(role));
    }

    const seededProjects = await admin.query<{ id: string }>(
      `INSERT INTO projects (tenant_id, name) VALUES ($1, 'rbac-A'), ($2, 'rbac-B') RETURNING id`,
      [tenantA, tenantB],
    );
    [projectAId, projectBId] = [
      seededProjects.rows[0].id,
      seededProjects.rows[1].id,
    ];
  });

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await app.close();
  });

  function auth(token: string): string {
    return `Bearer ${token}`;
  }

  describe('permission matrix (role x action, hierarchical)', () => {
    // list requer Usuario => todos passam
    it.each(ALL_ROLES)('GET /projects allowed for %s', async (role) => {
      await request(app.getHttpServer())
        .get('/projects')
        .set('Authorization', auth(tokenByRole.get(role)!))
        .expect(200);
    });

    // create requer Operador => user negado
    it.each([Role.ADMIN, Role.MANAGER, Role.OPERATOR])(
      'POST /projects allowed for %s',
      async (role) => {
        await request(app.getHttpServer())
          .post('/projects')
          .set('Authorization', auth(tokenByRole.get(role)!))
          .send({ name: `rbac-create-${role}-${randomUUID()}` })
          .expect(201);
      },
    );
    it('POST /projects denied for user (403)', async () => {
      await request(app.getHttpServer())
        .post('/projects')
        .set('Authorization', auth(tokenByRole.get(Role.USER)!))
        .send({ name: `rbac-create-user-${randomUUID()}` })
        .expect(403);
    });

    // update requer Gestor => admin/manager ok, operator/user negados
    it.each([Role.ADMIN, Role.MANAGER])(
      'PATCH /projects/:id allowed for %s',
      async (role) => {
        await request(app.getHttpServer())
          .patch(`/projects/${projectAId}`)
          .set('Authorization', auth(tokenByRole.get(role)!))
          .send({ description: `touched by ${role}` })
          .expect(200);
      },
    );
    it.each([Role.OPERATOR, Role.USER])(
      'PATCH /projects/:id denied for %s (403)',
      async (role) => {
        await request(app.getHttpServer())
          .patch(`/projects/${projectAId}`)
          .set('Authorization', auth(tokenByRole.get(role)!))
          .send({ description: 'nope' })
          .expect(403);
      },
    );

    // delete requer Admin => so admin
    it.each([Role.MANAGER, Role.OPERATOR, Role.USER])(
      'DELETE /projects/:id denied for %s (403)',
      async (role) => {
        await request(app.getHttpServer())
          .delete(`/projects/${randomUUID()}`)
          .set('Authorization', auth(tokenByRole.get(role)!))
          .expect(403);
      },
    );
    it('DELETE /projects/:id allowed for admin (204)', async () => {
      const created = await admin.query<{ id: string }>(
        `INSERT INTO projects (tenant_id, name) VALUES ($1, $2) RETURNING id`,
        [tenantA, `rbac-del-${randomUUID()}`],
      );
      await request(app.getHttpServer())
        .delete(`/projects/${created.rows[0].id}`)
        .set('Authorization', auth(tokenByRole.get(Role.ADMIN)!))
        .expect(204);
    });
  });

  describe('authentication is required by default', () => {
    it('rejects a business request without a token (401)', async () => {
      await request(app.getHttpServer()).get('/projects').expect(401);
    });
  });

  describe('tenant context + end-to-end isolation via API', () => {
    it('list only returns projects of the caller tenant', async () => {
      const res = await request(app.getHttpServer())
        .get('/projects')
        .set('Authorization', auth(tokenByRole.get(Role.USER)!))
        .expect(200);
      const rows = res.body as Array<{ id: string; tenantId: string }>;
      expect(rows.every((p) => p.tenantId === tenantA)).toBe(true);
      expect(rows.some((p) => p.id === projectAId)).toBe(true);
      expect(rows.some((p) => p.id === projectBId)).toBe(false);
    });

    it("tenant A admin cannot UPDATE tenant B's project (404, RLS-scoped)", async () => {
      await request(app.getHttpServer())
        .patch(`/projects/${projectBId}`)
        .set('Authorization', auth(tokenByRole.get(Role.ADMIN)!))
        .send({ description: 'cross-tenant' })
        .expect(404);
    });

    it("tenant A admin cannot DELETE tenant B's project (404, RLS-scoped)", async () => {
      await request(app.getHttpServer())
        .delete(`/projects/${projectBId}`)
        .set('Authorization', auth(tokenByRole.get(Role.ADMIN)!))
        .expect(404);
      // confirma que o projeto de B continua vivo
      const still = await admin.query('SELECT 1 FROM projects WHERE id = $1', [
        projectBId,
      ]);
      expect(still.rowCount).toBe(1);
    });
  });
});
