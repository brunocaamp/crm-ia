import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApp } from '../src/app.config';
import { AppModule } from '../src/app.module';
import { TenantDbService } from '../src/db/tenant-db.service';
import { MetricsSinkService } from '../src/etl/metrics-sink.service';
import { ProjectScopeService } from '../src/metrics/project-scope.service';

// Endpoints server-to-server da camada semantica (F2-T10), consumidos pelo
// server MCP de metricas em services/ai. Sem JWT — a fronteira e o
// InternalServiceGuard (token de servico + X-Tenant-Id), e o tenant do header e
// o que vira contexto e, dai, RLS.
//
// Isolamento multi-tenant obrigatorio (CLAUDE.md), e aqui ele importa mais que
// no /internal/crm: o que vaza numa consulta agregada e um NUMERO, que ninguem
// percebe olhando. Por isso os dois tenants tem a MESMA fonte, MESMA conta e
// MESMO dia, com valores diferentes — se o isolamento falhasse, os numeros se
// somariam em vez de sumirem.
//
// Requer o docker compose (Postgres com TimescaleDB) de pe + migrations.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const INTERNAL_TOKEN = 'internal-metrics-e2e-secret';

const ACCOUNT = 'act_internal_metrics';
const DAY = new Date('2026-06-01T00:00:00Z');
const FROM = '2026-06-01T00:00:00.000Z';
const TO = '2026-06-02T00:00:00.000Z';
const CAMPAIGN_LEVEL = { level: 'campaign', campaign_id: 'c1' };

// A: 10 cliques / 1000 impressoes. B: 999 / 99000, de proposito 100x.
const SEED = [
  { clicks: 10, impressions: 1000, spend: 100 },
  { clicks: 999, impressions: 99_000, spend: 9_900 },
] as const;

jest.setTimeout(30000);

describe('Internal metrics endpoints (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let tenantDb: TenantDbService;
  let tenantA: string;
  let tenantB: string;
  let projectA: string;
  let projectB: string;

  function get(path: string, tenantId: string) {
    return request(app.getHttpServer())
      .get(path)
      .set('X-Internal-Token', INTERNAL_TOKEN)
      .set('X-Tenant-Id', tenantId);
  }

  function post(path: string, tenantId: string, body: unknown) {
    return request(app.getHttpServer())
      .post(path)
      .set('X-Internal-Token', INTERNAL_TOKEN)
      .set('X-Tenant-Id', tenantId)
      .send(body);
  }

  async function cleanup(): Promise<void> {
    const owned = `(SELECT id FROM tenants WHERE slug LIKE 'int-metrics-%')`;
    await admin.query(`DELETE FROM metric_points WHERE tenant_id IN ${owned}`);
    await admin.query(
      `DELETE FROM project_metric_sources WHERE tenant_id IN ${owned}`,
    );
    await admin.query(`DELETE FROM projects WHERE tenant_id IN ${owned}`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'int-metrics-%'`);
  }

  beforeAll(async () => {
    process.env.INTERNAL_SERVICE_TOKEN = INTERNAL_TOKEN;
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    tenantDb = new TenantDbService();
    await cleanup();

    const tenants = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('Internal Metrics A', 'int-metrics-a'),
         ('Internal Metrics B', 'int-metrics-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [tenants.rows[0].id, tenants.rows[1].id];

    const projects = await admin.query<{ id: string }>(
      `INSERT INTO projects (tenant_id, name) VALUES
         ($1, 'int-metrics projeto A'), ($2, 'int-metrics projeto B')
       RETURNING id`,
      [tenantA, tenantB],
    );
    [projectA, projectB] = [projects.rows[0].id, projects.rows[1].id];

    const sink = new MetricsSinkService(tenantDb);
    const scopes = new ProjectScopeService(tenantDb);
    for (const [index, tenant] of [tenantA, tenantB].entries()) {
      const { clicks, impressions, spend } = SEED[index];
      await sink.upsert(
        tenant,
        { source: 'meta_ads', accountId: ACCOUNT, granularity: 'day' },
        [
          {
            metric: 'clicks',
            value: clicks,
            ts: DAY,
            dimensions: CAMPAIGN_LEVEL,
          },
          {
            metric: 'impressions',
            value: impressions,
            ts: DAY,
            dimensions: CAMPAIGN_LEVEL,
          },
          {
            metric: 'spend',
            value: spend,
            ts: DAY,
            dimensions: CAMPAIGN_LEVEL,
          },
        ],
      );
    }
    await scopes.replace(tenantA, projectA, [
      { source: 'meta_ads', accountId: ACCOUNT },
    ]);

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
    await tenantDb.onModuleDestroy();
    await app.close();
  });

  // --- auth fail-closed (mesma fronteira do /internal/crm) ---

  it('rejects without X-Internal-Token', async () => {
    await request(app.getHttpServer())
      .post('/internal/metrics/timeseries')
      .set('X-Tenant-Id', tenantA)
      .send({ metric: 'clicks', from: FROM, to: TO })
      .expect(401);
  });

  it('rejects with a wrong X-Internal-Token', async () => {
    await request(app.getHttpServer())
      .get('/internal/metrics/catalog')
      .set('X-Internal-Token', 'wrong')
      .set('X-Tenant-Id', tenantA)
      .expect(401);
  });

  it('rejects without X-Tenant-Id', async () => {
    await request(app.getHttpServer())
      .get('/internal/metrics/catalog')
      .set('X-Internal-Token', INTERNAL_TOKEN)
      .expect(400);
  });

  // --- leitura correta ---

  it('serves the metric catalog and a single definition', async () => {
    const list = await get('/internal/metrics/catalog', tenantA).expect(200);
    const ids = (list.body as { metrics: Array<{ id: string }> }).metrics.map(
      (metric) => metric.id,
    );
    expect(ids).toEqual(expect.arrayContaining(['spend', 'ctr', 'cpa']));

    const one = await get('/internal/metrics/catalog/ctr', tenantA).expect(200);
    expect(one.body).toMatchObject({ id: 'ctr', kind: 'ratio' });
  });

  it('404s an unknown metric definition', async () => {
    await get('/internal/metrics/catalog/nao_existe', tenantA).expect(404);
  });

  it('reads a timeseries with the value that was ingested', async () => {
    const res = await post('/internal/metrics/timeseries', tenantA, {
      metric: 'clicks',
      from: FROM,
      to: TO,
      filters: { level: 'campaign' },
    }).expect(200);

    const body = res.body as {
      total: { value: number };
      points: Array<{ value: number }>;
    };
    expect(body.total.value).toBe(10);
    expect(body.points).toHaveLength(1);
  });

  it('breaks a metric down by campaign', async () => {
    const res = await post('/internal/metrics/breakdown', tenantA, {
      metric: 'spend',
      dimension: 'campaign_id',
      from: FROM,
      to: TO,
      filters: { level: 'campaign' },
    }).expect(200);

    const body = res.body as { rows: Array<{ key: string; value: number }> };
    expect(body.rows).toEqual([
      expect.objectContaining({ key: 'c1', value: 100 }),
    ]);
  });

  it('compares against a derived previous window', async () => {
    const res = await post('/internal/metrics/compare', tenantA, {
      metric: 'clicks',
      from: FROM,
      to: TO,
      filters: { level: 'campaign' },
    }).expect(200);

    const body = res.body as {
      current: { value: number };
      previous: { value: number | null; from: string };
      deltaPercent: number | null;
    };
    expect(body.current.value).toBe(10);
    // A janela anterior de mesma duracao (o dia anterior) esta vazia — e a base
    // zero nao vira variacao infinita, vira null.
    expect(body.previous.from).toBe('2026-05-31T00:00:00.000Z');
    expect(body.deltaPercent).toBeNull();
  });

  it('translates an invalid request into 400 WITH the reason', async () => {
    // A mensagem e o que o server MCP repassa ao agente para ele corrigir o
    // argumento — 400 mudo faria o agente desistir.
    const res = await post('/internal/metrics/timeseries', tenantA, {
      metric: 'cpa',
      from: FROM,
      to: TO,
      filters: { level: 'campaign' },
    }).expect(400);
    expect(JSON.stringify(res.body)).toContain('action_type');
  });

  // --- 🔒 isolamento ---

  it('tenant A never sees tenant B numbers (same source, account and day)', async () => {
    const a = await post('/internal/metrics/timeseries', tenantA, {
      metric: 'clicks',
      from: FROM,
      to: TO,
      filters: { level: 'campaign' },
    }).expect(200);
    const b = await post('/internal/metrics/timeseries', tenantB, {
      metric: 'clicks',
      from: FROM,
      to: TO,
      filters: { level: 'campaign' },
    }).expect(200);

    expect((a.body as { total: { value: number } }).total.value).toBe(10);
    expect((b.body as { total: { value: number } }).total.value).toBe(999);
  });

  it('isolation holds on breakdown and compare too', async () => {
    const breakdown = await post('/internal/metrics/breakdown', tenantB, {
      metric: 'spend',
      dimension: 'campaign_id',
      from: FROM,
      to: TO,
      filters: { level: 'campaign' },
    }).expect(200);
    expect(
      (breakdown.body as { rows: Array<{ value: number }> }).rows[0].value,
    ).toBe(9_900);

    const compare = await post('/internal/metrics/compare', tenantB, {
      metric: 'impressions',
      from: FROM,
      to: TO,
      filters: { level: 'campaign' },
    }).expect(200);
    expect((compare.body as { current: { value: number } }).current.value).toBe(
      99_000,
    );
  });

  it('tenant B cannot scope a query to tenant A project (404, never the data)', async () => {
    await post('/internal/metrics/timeseries', tenantB, {
      metric: 'clicks',
      from: FROM,
      to: TO,
      projectId: projectA,
      filters: { level: 'campaign' },
    }).expect(404);
  });

  it('a project without links returns empty, never the whole tenant', async () => {
    // Fail-closed da F2-T7: o B tem dado, mas o projeto dele nao tem vinculo.
    const res = await post('/internal/metrics/timeseries', tenantB, {
      metric: 'clicks',
      from: FROM,
      to: TO,
      projectId: projectB,
      filters: { level: 'campaign' },
    }).expect(200);

    const body = res.body as {
      total: { value: number | null };
      warnings: string[];
    };
    expect(body.total.value).toBeNull();
    expect(body.warnings.join(' ')).toContain('sem fontes vinculadas');
  });

  it('scoped query returns the linked account data', async () => {
    const res = await post('/internal/metrics/timeseries', tenantA, {
      metric: 'clicks',
      from: FROM,
      to: TO,
      projectId: projectA,
      filters: { level: 'campaign' },
    }).expect(200);
    expect((res.body as { total: { value: number } }).total.value).toBe(10);
  });

  // --- 🔒 nenhuma escrita exposta ---

  it('exposes no mutation route under /internal/metrics', async () => {
    // Mutar o vinculo projeto->fonte continua exigindo JWT de manager: a rota
    // simplesmente nao existe nesta fronteira.
    for (const [method, path] of [
      ['put', `/internal/metrics/projects/${projectA}/metric-sources`],
      ['delete', `/internal/metrics/projects/${projectA}/metric-sources`],
      ['post', '/internal/metrics/catalog'],
    ] as const) {
      await request(app.getHttpServer())
        [method](path)
        .set('X-Internal-Token', INTERNAL_TOKEN)
        .set('X-Tenant-Id', tenantA)
        .send({ sources: [] })
        .expect(404);
    }
  });
});
