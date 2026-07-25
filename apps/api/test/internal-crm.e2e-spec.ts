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
const INTERNAL_TOKEN = 'internal-crm-e2e-secret';

jest.setTimeout(30000);

// Endpoint server-to-server (F1-T6) consumido pelo server MCP do CRM em
// services/ai. Sem JWT — a fronteira e InternalServiceGuard (token de servico
// + X-Tenant-Id). Teste de isolamento multi-tenant obrigatorio (CLAUDE.md).
describe('Internal CRM endpoints (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let tenantA: string;
  let tenantB: string;
  let projectA: string;
  let projectB: string;

  async function cleanup(): Promise<void> {
    await admin.query(
      `DELETE FROM projects WHERE name LIKE 'internal-crm-test %'`,
    );
    await admin.query(
      `DELETE FROM folders WHERE name LIKE 'internal-crm-test %'`,
    );
    await admin.query(
      `DELETE FROM tenants WHERE slug LIKE 'internal-crm-test-%'`,
    );
  }

  beforeAll(async () => {
    process.env.INTERNAL_SERVICE_TOKEN = INTERNAL_TOKEN;
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();

    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('Internal CRM Test A', 'internal-crm-test-a'),
         ('Internal CRM Test B', 'internal-crm-test-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seeded.rows[0].id, seeded.rows[1].id];

    const seededProjects = await admin.query<{ id: string }>(
      `INSERT INTO projects (tenant_id, name) VALUES
         ($1, 'internal-crm-test A1'), ($2, 'internal-crm-test B1')
       RETURNING id`,
      [tenantA, tenantB],
    );
    [projectA, projectB] = [
      seededProjects.rows[0].id,
      seededProjects.rows[1].id,
    ];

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
  });

  it('rejects without X-Internal-Token', async () => {
    await request(app.getHttpServer())
      .get('/internal/crm/projects')
      .set('X-Tenant-Id', tenantA)
      .expect(401);
  });

  it('rejects with a wrong X-Internal-Token', async () => {
    await request(app.getHttpServer())
      .get('/internal/crm/projects')
      .set('X-Internal-Token', 'wrong')
      .set('X-Tenant-Id', tenantA)
      .expect(401);
  });

  it('rejects without X-Tenant-Id', async () => {
    await request(app.getHttpServer())
      .get('/internal/crm/projects')
      .set('X-Internal-Token', INTERNAL_TOKEN)
      .expect(400);
  });

  it('tenant A only sees its own projects (isolation)', async () => {
    const res = await request(app.getHttpServer())
      .get('/internal/crm/projects')
      .set('X-Internal-Token', INTERNAL_TOKEN)
      .set('X-Tenant-Id', tenantA)
      .expect(200);
    const ids = (res.body as Array<{ id: string }>).map((p) => p.id);
    expect(ids).toContain(projectA);
    expect(ids).not.toContain(projectB);
  });

  it('tenant A cannot fetch tenant B project by id (404)', async () => {
    await request(app.getHttpServer())
      .get(`/internal/crm/projects/${projectB}`)
      .set('X-Internal-Token', INTERNAL_TOKEN)
      .set('X-Tenant-Id', tenantA)
      .expect(404);
  });

  it('fetches a single project scoped to the tenant', async () => {
    const res = await request(app.getHttpServer())
      .get(`/internal/crm/projects/${projectA}`)
      .set('X-Internal-Token', INTERNAL_TOKEN)
      .set('X-Tenant-Id', tenantA)
      .expect(200);
    expect((res.body as { id: string }).id).toBe(projectA);
  });

  it('lists folders scoped to the tenant (empty is fine, just proves it runs under context)', async () => {
    await request(app.getHttpServer())
      .get('/internal/crm/folders')
      .set('X-Internal-Token', INTERNAL_TOKEN)
      .set('X-Tenant-Id', tenantB)
      .expect(200);
  });
});
