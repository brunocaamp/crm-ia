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

interface CurrentTenant {
  id: string;
  name: string;
  slug: string;
}

describe('GET /tenants/current (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let tenantA: string;
  let tenantB: string;
  let tokenA: string;

  async function cleanup(): Promise<void> {
    await admin.query(
      `DELETE FROM memberships WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'tenants-test-%')`,
    );
    await admin.query(`DELETE FROM users WHERE email LIKE 'tenants-test-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'tenants-test-%'`);
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();

    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('Tenants Test A', 'tenants-test-a'), ('Tenants Test B', 'tenants-test-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seeded.rows[0].id, seeded.rows[1].id];

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();

    const email = `tenants-test-${randomUUID()}@example.com`;
    await request(app.getHttpServer())
      .post('/auth/signup')
      .send({ tenantId: tenantA, email, password: PASSWORD, name: 'User A' })
      .expect(201);
    const login = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ tenantId: tenantA, email, password: PASSWORD })
      .expect(200);
    tokenA = (login.body as Tokens).accessToken;
  });

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await app.close();
  });

  it('returns the current tenant of the authenticated caller', async () => {
    const res = await request(app.getHttpServer())
      .get('/tenants/current')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    const body = res.body as CurrentTenant;
    expect(body.id).toBe(tenantA);
    expect(body.name).toBe('Tenants Test A');
    expect(body.slug).toBe('tenants-test-a');
    // Isolamento: nunca devolve dados de outro tenant.
    expect(body.id).not.toBe(tenantB);
  });

  it('rejects the request without a token (401)', async () => {
    await request(app.getHttpServer()).get('/tenants/current').expect(401);
  });
});
