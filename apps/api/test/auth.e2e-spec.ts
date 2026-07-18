import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApp } from '../src/app.config';
import { AppModule } from '../src/app.module';
import type { SessionTokens } from '../src/auth/auth.service';

interface MeResponse {
  userId: string;
  tenantId: string;
}

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';

const PASSWORD = 'correct horse battery staple';

jest.setTimeout(30000);

function uniqueEmail(label: string): string {
  return `auth-test-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
}

async function withEnvOverride(
  key: string,
  value: string,
  fn: () => Promise<void>,
): Promise<void> {
  const previous = process.env[key];
  process.env[key] = value;
  try {
    await fn();
  } finally {
    if (previous === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous;
    }
  }
}

describe('Auth (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let tenantA: string;
  let tenantB: string;

  async function cleanup(): Promise<void> {
    await admin.query(
      `DELETE FROM memberships WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'auth-test-%')`,
    );
    await admin.query(`DELETE FROM users WHERE email LIKE 'auth-test-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'auth-test-%'`);
  }

  async function signup(
    tenantId: string,
    email: string,
    name: string,
  ): Promise<SessionTokens> {
    const res = await request(app.getHttpServer())
      .post('/auth/signup')
      .send({ tenantId, email, password: PASSWORD, name })
      .expect(201);
    return res.body as SessionTokens;
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();

    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('Auth Test A', 'auth-test-a'), ('Auth Test B', 'auth-test-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seeded.rows[0].id, seeded.rows[1].id];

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

  it('signup creates a user and a "member" membership in the given tenant', async () => {
    const email = uniqueEmail('signup');
    const tokens = await signup(tenantA, email, 'Test User');

    expect(tokens.accessToken).toEqual(expect.any(String));
    expect(tokens.refreshToken).toEqual(expect.any(String));

    const membership = await admin.query<{ slug: string }>(
      `SELECT r.slug FROM memberships m
       JOIN roles r ON r.id = m.role_id
       JOIN users u ON u.id = m.user_id
       WHERE u.email = $1 AND m.tenant_id = $2`,
      [email, tenantA],
    );
    expect(membership.rows).toHaveLength(1);
    expect(membership.rows[0].slug).toBe('member');
  });

  it('signup with a duplicate email returns 409', async () => {
    const email = uniqueEmail('dup');
    await signup(tenantA, email, 'Dup User');
    await request(app.getHttpServer())
      .post('/auth/signup')
      .send({ tenantId: tenantA, email, password: PASSWORD, name: 'Dup User' })
      .expect(409);
  });

  it('login with valid credentials returns tokens', async () => {
    const email = uniqueEmail('login-ok');
    await signup(tenantA, email, 'Login OK');

    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ tenantId: tenantA, email, password: PASSWORD })
      .expect(200);
    const tokens = res.body as SessionTokens;

    expect(tokens.accessToken).toEqual(expect.any(String));
    expect(tokens.refreshToken).toEqual(expect.any(String));
  });

  it('login with the wrong password returns a generic 401', async () => {
    const email = uniqueEmail('login-badpw');
    await signup(tenantA, email, 'Bad Pw');

    await request(app.getHttpServer())
      .post('/auth/login')
      .send({ tenantId: tenantA, email, password: 'wrong password' })
      .expect(401);
  });

  it('login against the wrong tenant returns the same generic 401 (no enumeration)', async () => {
    const email = uniqueEmail('login-wrong-tenant');
    await signup(tenantA, email, 'Wrong Tenant');

    await request(app.getHttpServer())
      .post('/auth/login')
      .send({ tenantId: tenantB, email, password: PASSWORD })
      .expect(401);
  });

  it('rate-limits repeated failed logins for the same tenant+email', async () => {
    const email = uniqueEmail('ratelimit');
    await signup(tenantA, email, 'Rate Limit');

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await request(app.getHttpServer())
        .post('/auth/login')
        .send({ tenantId: tenantA, email, password: 'wrong password' })
        .expect(401);
    }
    await request(app.getHttpServer())
      .post('/auth/login')
      .send({ tenantId: tenantA, email, password: 'wrong password' })
      .expect(429);
  });

  it('refresh issues a new access token and rotates the refresh token', async () => {
    const email = uniqueEmail('refresh-ok');
    const { refreshToken } = await signup(tenantA, email, 'Refresh OK');

    const refreshRes = await request(app.getHttpServer())
      .post('/auth/refresh')
      .send({ refreshToken })
      .expect(200);
    const rotated = refreshRes.body as SessionTokens;

    expect(rotated.accessToken).toEqual(expect.any(String));
    expect(rotated.refreshToken).not.toBe(refreshToken);

    // token antigo ja foi consumido pela rotacao — reuso deve falhar
    await request(app.getHttpServer())
      .post('/auth/refresh')
      .send({ refreshToken })
      .expect(401);
  });

  it('refresh with an expired token is rejected', async () => {
    await withEnvOverride('REFRESH_TOKEN_TTL_SECONDS', '1', async () => {
      const email = uniqueEmail('refresh-expired');
      const { refreshToken } = await signup(tenantA, email, 'Refresh Expired');

      await new Promise((resolve) => setTimeout(resolve, 1200));

      await request(app.getHttpServer())
        .post('/auth/refresh')
        .send({ refreshToken })
        .expect(401);
    });
  });

  it('logout revokes the refresh token', async () => {
    const email = uniqueEmail('logout');
    const { refreshToken } = await signup(tenantA, email, 'Logout');

    await request(app.getHttpServer())
      .post('/auth/logout')
      .send({ refreshToken })
      .expect(204);

    await request(app.getHttpServer())
      .post('/auth/refresh')
      .send({ refreshToken })
      .expect(401);
  });

  describe('GET /auth/me', () => {
    it('returns the current session for a valid access token', async () => {
      const email = uniqueEmail('me-ok');
      const { accessToken } = await signup(tenantA, email, 'Me OK');

      const res = await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${accessToken}`)
        .expect(200);
      const body = res.body as MeResponse;

      expect(body.tenantId).toBe(tenantA);
    });

    it('rejects a request without a token', async () => {
      await request(app.getHttpServer()).get('/auth/me').expect(401);
    });

    it('rejects an expired access token', async () => {
      await withEnvOverride('JWT_ACCESS_TTL_SECONDS', '1', async () => {
        const email = uniqueEmail('me-expired');
        const { accessToken } = await signup(tenantA, email, 'Me Expired');

        await new Promise((resolve) => setTimeout(resolve, 1200));

        await request(app.getHttpServer())
          .get('/auth/me')
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(401);
      });
    });
  });
});
