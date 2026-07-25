import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApp } from '../src/app.config';
import { AppModule } from '../src/app.module';
import { Role } from '../src/authz/role';
import { ProviderOAuthClient } from '../src/data-sources/provider-oauth.client';

// e2e das conexoes de fontes de dados (F2-T1). O ProviderOAuthClient (unica
// fronteira de rede com Meta/Google) e trocado por um fake deterministico —
// nenhum request externo. Prova: um tenant conecta via OAuth (authorize ->
// callback), token guardado CRIPTOGRAFADO, refresh renova, e o tenant B nunca
// ve/mexe na conexao do A. Requer o docker compose (Postgres + Redis) de pe.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

const ACCESS_TOKEN_A = 'plaintext-access-token-A-nao-pode-vazar';
const ACCESS_TOKEN_A_RENEWED = 'plaintext-access-token-A-renovado';

jest.setTimeout(40000);

interface Tokens {
  accessToken: string;
  refreshToken: string;
}

// Fake da fronteira OAuth. buildAuthorizeUrl ecoa o `state` para o teste
// conseguir montar o callback; exchange/refresh devolvem tokens fixos.
const fakeProviderClient = {
  buildAuthorizeUrl: (
    _config: unknown,
    params: { state: string; codeChallenge?: string },
  ) => `https://provider.test/authorize?state=${params.state}`,
  exchangeCode: jest.fn(() =>
    Promise.resolve({
      accessToken: ACCESS_TOKEN_A,
      refreshToken: 'refresh-token-A',
      expiresAt: new Date(Date.now() + 3600_000),
      scope: 'https://www.googleapis.com/auth/webmasters.readonly',
    }),
  ),
  resolveIdentity: jest.fn(() =>
    Promise.resolve({
      accountId: 'site-A.example.com',
      accountName: 'site-A.example.com',
    }),
  ),
  refreshTokens: jest.fn(() =>
    Promise.resolve({
      accessToken: ACCESS_TOKEN_A_RENEWED,
      refreshToken: 'refresh-token-A',
      expiresAt: new Date(Date.now() + 3600_000),
      scope: null,
    }),
  ),
};

describe('DataSources (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let tenantA: string;
  let tenantB: string;
  const aTokens = new Map<Role, string>();
  let bAdminToken: string;
  const savedEnv = {
    web: process.env.WEB_APP_URL,
  };

  async function cleanup(): Promise<void> {
    await admin.query(
      `DELETE FROM data_source_connections WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'ds-e2e-%')`,
    );
    await admin.query(
      `DELETE FROM memberships WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'ds-e2e-%')`,
    );
    await admin.query(`DELETE FROM users WHERE email LIKE 'ds-e2e-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'ds-e2e-%'`);
  }

  async function tokenForRole(tenantId: string, role: Role): Promise<string> {
    const email = `ds-e2e-${role}-${randomUUID()}@example.com`;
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
    // Callback devolve JSON (nao redireciona) quando WEB_APP_URL nao esta setado.
    delete process.env.WEB_APP_URL;

    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();
    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('DS E2E A', 'ds-e2e-a'), ('DS E2E B', 'ds-e2e-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seeded.rows[0].id, seeded.rows[1].id];

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ProviderOAuthClient)
      .useValue(fakeProviderClient)
      .compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();

    for (const role of [Role.USER, Role.MANAGER, Role.ADMIN]) {
      aTokens.set(role, await tokenForRole(tenantA, role));
    }
    bAdminToken = await tokenForRole(tenantB, Role.ADMIN);
  });

  afterAll(async () => {
    if (savedEnv.web !== undefined) {
      process.env.WEB_APP_URL = savedEnv.web;
    }
    await cleanup();
    await admin.end();
    await app.close();
  });

  const auth = (t: string) => `Bearer ${t}`;

  // Conecta a conta do tenant A via OAuth e devolve o connectionId.
  async function connectGscForA(): Promise<string> {
    const authorizeRes = await request(app.getHttpServer())
      .post('/data-sources/connections/gsc/authorize')
      .set('Authorization', auth(aTokens.get(Role.MANAGER)!))
      .expect(201);
    const url = new URL(
      (authorizeRes.body as { authorizeUrl: string }).authorizeUrl,
    );
    const state = url.searchParams.get('state')!;
    expect(state).toBeTruthy();

    const callbackRes = await request(app.getHttpServer())
      .get('/data-sources/oauth/callback')
      .query({ code: 'fake-auth-code', state })
      .expect(200);
    expect(callbackRes.body).toMatchObject({
      result: 'connected',
      provider: 'gsc',
      status: 'active',
    });
    return (callbackRes.body as { connectionId: string }).connectionId;
  }

  describe('RBAC do authorize', () => {
    it('authorize negado para user (403)', async () => {
      await request(app.getHttpServer())
        .post('/data-sources/connections/gsc/authorize')
        .set('Authorization', auth(aTokens.get(Role.USER)!))
        .expect(403);
    });

    it('provedor desconhecido => 400', async () => {
      await request(app.getHttpServer())
        .post('/data-sources/connections/bogus/authorize')
        .set('Authorization', auth(aTokens.get(Role.MANAGER)!))
        .expect(400);
    });
  });

  describe('fluxo OAuth + cofre', () => {
    let connectionId: string;

    it('um tenant conecta uma conta via OAuth (authorize -> callback)', async () => {
      connectionId = await connectGscForA();
      expect(connectionId).toEqual(expect.any(String));
    });

    it('GET /connections lista a conexao do tenant (sem tokens)', async () => {
      const res = await request(app.getHttpServer())
        .get('/data-sources/connections')
        .set('Authorization', auth(aTokens.get(Role.USER)!))
        .expect(200);
      const rows = res.body as Record<string, unknown>[];
      const found = rows.find((r) => r.id === connectionId);
      expect(found).toBeDefined();
      expect(found).toMatchObject({ provider: 'gsc', status: 'active' });
      // Nenhum campo de token vaza pela API.
      expect(JSON.stringify(rows)).not.toContain(ACCESS_TOKEN_A);
      expect(found).not.toHaveProperty('accessTokenEnc');
    });

    it('token guardado CRIPTOGRAFADO em repouso (nunca em texto)', async () => {
      const cred = await admin.query<{
        access_token_enc: string;
        key_version: number;
      }>(
        `SELECT access_token_enc, key_version FROM data_source_credentials WHERE connection_id = $1`,
        [connectionId],
      );
      expect(cred.rows).toHaveLength(1);
      expect(cred.rows[0].access_token_enc).not.toContain(ACCESS_TOKEN_A);
      // Formato ivB64.tagB64.ctB64.
      expect(cred.rows[0].access_token_enc.split('.')).toHaveLength(3);
      expect(cred.rows[0].key_version).toBe(1);
    });

    it('refresh manual renova o token (novo ciphertext em repouso)', async () => {
      const before = await admin.query<{ access_token_enc: string }>(
        `SELECT access_token_enc FROM data_source_credentials WHERE connection_id = $1`,
        [connectionId],
      );
      const res = await request(app.getHttpServer())
        .post(`/data-sources/connections/${connectionId}/refresh`)
        .set('Authorization', auth(aTokens.get(Role.MANAGER)!))
        .expect(201);
      expect(res.body).toMatchObject({ status: 'refreshed' });

      const after = await admin.query<{ access_token_enc: string }>(
        `SELECT access_token_enc FROM data_source_credentials WHERE connection_id = $1`,
        [connectionId],
      );
      // Ciphertext mudou (novo token cifrado) e continua sem texto claro.
      expect(after.rows[0].access_token_enc).not.toBe(
        before.rows[0].access_token_enc,
      );
      expect(after.rows[0].access_token_enc).not.toContain(
        ACCESS_TOKEN_A_RENEWED,
      );
    });
  });

  describe('isolamento por tenant', () => {
    let connectionId: string;

    beforeAll(async () => {
      connectionId = await connectGscForA();
    });

    it('tenant B nao ve a conexao do tenant A', async () => {
      const res = await request(app.getHttpServer())
        .get('/data-sources/connections')
        .set('Authorization', auth(bAdminToken))
        .expect(200);
      const rows = res.body as { id: string }[];
      expect(rows.some((r) => r.id === connectionId)).toBe(false);
    });

    it('tenant B (admin) nao deleta a conexao do tenant A (404)', async () => {
      await request(app.getHttpServer())
        .delete(`/data-sources/connections/${connectionId}`)
        .set('Authorization', auth(bAdminToken))
        .expect(404);
      // Continua viva para o tenant A.
      const check = await admin.query(
        `SELECT 1 FROM data_source_connections WHERE id = $1`,
        [connectionId],
      );
      expect(check.rows).toHaveLength(1);
    });

    it('tenant A (admin) deleta a propria conexao (204) e o cofre cai junto', async () => {
      await request(app.getHttpServer())
        .delete(`/data-sources/connections/${connectionId}`)
        .set('Authorization', auth(aTokens.get(Role.ADMIN)!))
        .expect(204);
      const cred = await admin.query(
        `SELECT 1 FROM data_source_credentials WHERE connection_id = $1`,
        [connectionId],
      );
      expect(cred.rows).toHaveLength(0);
    });
  });
});
