import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type Redis from 'ioredis';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApp } from '../src/app.config';
import { AppModule } from '../src/app.module';
import { Role } from '../src/authz/role';
import { TenantDbService } from '../src/db/tenant-db.service';
import { EtlConsumer } from '../src/etl/etl.consumer';
import { MetricsSinkService } from '../src/etl/metrics-sink.service';
import type { MetricPointInput } from '../src/etl/adapter.interface';
import { REDIS_CLIENT } from '../src/redis/redis.module';

// e2e da API de dashboards (F2-T8): prova os criterios de aceite do card
// contra Postgres+TimescaleDB+Redis de verdade —
//
//  1. um lote (1 POST) devolve os MESMOS numeros que as chamadas individuais
//     /metrics/* equivalentes (KPI pago + organico, serie, breakdown, compare);
//  2. a contagem de queries e LIMITADA POR PAINEL, nunca pelo volume de dado
//     por tras da metrica — e cai a ZERO com o cache quente;
//  3. o cache e escopado por tenant mesmo com parametros byte-identicos entre
//     tenants (o risco novo que este card introduz: e a PRIMEIRA estrutura de
//     dado do modulo que nao passa pelo RLS do Postgres);
//  4. filtros dentro do lote funcionam; teto de paineis; falha parcial isolada
//     por painel; escopo por projeto (com memoizacao de escopo repetido).
//
// Requer o docker compose (Postgres com TimescaleDB + Redis) + migrations.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

const META = 'meta_ads';
const INSTAGRAM = 'instagram_insights';

const AD_ACCOUNT = 'act_dash880';
const IG_ACCOUNT = 'ig-dash880';
const FILTER_ACCOUNT = 'act_dashfilter880';
const ISO_ACCOUNT = 'act_dashiso880';
const GROWTH_ACCOUNT = 'act_dashgrowth880';

const FROM = '2026-06-10T00:00:00.000Z';
const TO = '2026-06-12T00:00:00.000Z';
const D1 = new Date('2026-06-10T00:00:00.000Z');
const D2 = new Date('2026-06-11T00:00:00.000Z');

const ISO_FROM = '2026-07-01T00:00:00.000Z';
const ISO_TO = '2026-07-02T00:00:00.000Z';
const ISO_DAY = new Date('2026-07-01T00:00:00.000Z');

jest.setTimeout(60000);

interface Tokens {
  accessToken: string;
}

interface ValueData {
  value: number | null;
  components: Record<string, number | null>;
  sources: string[];
  warnings: string[];
}

interface PanelResult {
  id: string;
  ok: boolean;
  // O formato real depende de `shape` (value/timeseries/breakdown/compare) —
  // cada teste faz o `as` para o formato que pediu.
  data?: unknown;
  error?: string;
}

interface BatchBody {
  results: PanelResult[];
}

describe('API de dashboards (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let sink: MetricsSinkService;
  let tenantDb: TenantDbService;
  let redis: Redis;
  let tenantA: string;
  let tenantB: string;
  let userToken: string;
  let userTokenB: string;
  let managerToken: string;
  let scopedProject: string;
  let emptyProject: string;

  async function cleanup(): Promise<void> {
    const owned = `(SELECT id FROM tenants WHERE slug LIKE 'dash-e2e-%')`;
    await admin.query(`DELETE FROM metric_points WHERE tenant_id IN ${owned}`);
    await admin.query(
      `DELETE FROM project_metric_sources WHERE tenant_id IN ${owned}`,
    );
    await admin.query(`DELETE FROM projects WHERE tenant_id IN ${owned}`);
    await admin.query(`DELETE FROM memberships WHERE tenant_id IN ${owned}`);
    await admin.query(`DELETE FROM users WHERE email LIKE 'dash-e2e-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'dash-e2e-%'`);
  }

  async function tokenForRole(tenantId: string, role: Role): Promise<string> {
    const email = `dash-e2e-${role}-${randomUUID()}@example.com`;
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

  const auth = (token: string) => `Bearer ${token}`;

  function batch(panels: unknown[], token = userToken) {
    return request(app.getHttpServer())
      .post('/dashboards/query')
      .set('Authorization', auth(token))
      .send({ panels }) as unknown as Promise<{
      body: BatchBody;
      status: number;
    }>;
  }

  // Os paineis do lote carregam `id`/`shape` (e `dimension`, que so o breakdown
  // usa) — os endpoints /metrics/* individuais tem DTOs proprios e o
  // ValidationPipe global e forbidNonWhitelisted, entao a comparacao direta
  // precisa dos MESMOS campos que o DTO de cada endpoint aceita.
  function toDirectRequest(
    panel: Record<string, unknown>,
  ): Record<string, unknown> {
    const rest = { ...panel };
    delete rest.id;
    delete rest.shape;
    return rest;
  }

  function post<T>(path: string, body: unknown, token = userToken) {
    return request(app.getHttpServer())
      .post(path)
      .set('Authorization', auth(token))
      .send(body) as unknown as Promise<{ body: T; status: number }>;
  }

  async function flushDashboardCache(): Promise<void> {
    const keys = await redis.keys('dash:cache:*');
    if (keys.length > 0) {
      await redis.del(...keys);
    }
  }

  // Campanhas de um dia: spend/clicks/impressions por campanha, repetidos nos
  // `days` informados. `level:'campaign'` sempre — e a dimensao que a camada
  // semantica exige fixada para nao contar o mesmo investimento duas vezes.
  async function seedCampaigns(
    tenantId: string,
    accountId: string,
    campaigns: Array<{
      id: string;
      spend: number;
      clicks: number;
      impressions: number;
    }>,
    days: Date[] = [D1, D2],
  ): Promise<void> {
    const points: MetricPointInput[] = [];
    for (const ts of days) {
      for (const c of campaigns) {
        points.push(
          {
            metric: 'spend',
            value: c.spend,
            ts,
            dimensions: { level: 'campaign', campaign_id: c.id },
          },
          {
            metric: 'clicks',
            value: c.clicks,
            ts,
            dimensions: { level: 'campaign', campaign_id: c.id },
          },
          {
            metric: 'impressions',
            value: c.impressions,
            ts,
            dimensions: { level: 'campaign', campaign_id: c.id },
          },
        );
      }
    }
    await sink.upsert(
      tenantId,
      { source: META, accountId, granularity: 'day' },
      points,
    );
  }

  async function seedFollowers(
    tenantId: string,
    accountId: string,
    value: number,
  ): Promise<void> {
    await sink.upsert(
      tenantId,
      { source: INSTAGRAM, accountId, granularity: 'day' },
      [
        {
          metric: 'followers',
          value,
          ts: D2,
          dimensions: { level: 'account' },
        },
      ],
    );
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();
    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('Dash E2E A', 'dash-e2e-a'), ('Dash E2E B', 'dash-e2e-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seeded.rows[0].id, seeded.rows[1].id];

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(EtlConsumer)
      .useValue({
        onModuleInit: () => undefined,
        onModuleDestroy: () => undefined,
      })
      .compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
    sink = app.get(MetricsSinkService);
    tenantDb = app.get(TenantDbService);
    redis = app.get<Redis>(REDIS_CLIENT);

    userToken = await tokenForRole(tenantA, Role.USER);
    managerToken = await tokenForRole(tenantA, Role.MANAGER);
    userTokenB = await tokenForRole(tenantB, Role.USER);

    await seedCampaigns(tenantA, AD_ACCOUNT, [
      { id: 'c0', spend: 10, clicks: 5, impressions: 100 },
      { id: 'c1', spend: 10, clicks: 5, impressions: 100 },
    ]);
    await seedFollowers(tenantA, IG_ACCOUNT, 500);
    await seedCampaigns(
      tenantA,
      FILTER_ACCOUNT,
      [
        { id: 'f1', spend: 30, clicks: 3, impressions: 60 },
        { id: 'f2', spend: 70, clicks: 7, impressions: 140 },
      ],
      [D1],
    );
    await sink.upsert(
      tenantA,
      { source: META, accountId: ISO_ACCOUNT, granularity: 'day' },
      [
        {
          metric: 'spend',
          value: 111,
          ts: ISO_DAY,
          dimensions: { level: 'campaign', campaign_id: 'iso' },
        },
      ],
    );
    await sink.upsert(
      tenantB,
      { source: META, accountId: ISO_ACCOUNT, granularity: 'day' },
      [
        {
          metric: 'spend',
          value: 222,
          ts: ISO_DAY,
          dimensions: { level: 'campaign', campaign_id: 'iso' },
        },
      ],
    );

    const projects = await admin.query<{ id: string }>(
      `INSERT INTO projects (tenant_id, name) VALUES ($1, 'Com fonte'), ($1, 'Sem fonte')
       RETURNING id`,
      [tenantA],
    );
    [scopedProject, emptyProject] = [projects.rows[0].id, projects.rows[1].id];
    await request(app.getHttpServer())
      .put(`/projects/${scopedProject}/metric-sources`)
      .set('Authorization', auth(managerToken))
      .send({ sources: [{ source: META, accountId: AD_ACCOUNT }] })
      .expect(200);
  });

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await app.close();
  });

  beforeEach(async () => {
    await flushDashboardCache();
    tenantDb.resetQueryCount();
  });

  describe('lote misto', () => {
    it('devolve os mesmos numeros que as chamadas individuais /metrics/* equivalentes (KPI pago + organico, serie, breakdown, compare)', async () => {
      const panels = [
        {
          id: 'kpi-spend',
          shape: 'value',
          metric: 'spend',
          from: FROM,
          to: TO,
          accountId: AD_ACCOUNT,
          filters: { level: 'campaign' },
        },
        {
          id: 'kpi-followers',
          shape: 'value',
          metric: 'followers',
          from: FROM,
          to: TO,
          accountId: IG_ACCOUNT,
          filters: { level: 'account' },
        },
        {
          id: 'series-clicks',
          shape: 'timeseries',
          metric: 'clicks',
          from: FROM,
          to: TO,
          accountId: AD_ACCOUNT,
          filters: { level: 'campaign' },
        },
        {
          id: 'break-campaign',
          shape: 'breakdown',
          metric: 'spend',
          dimension: 'campaign_id',
          from: FROM,
          to: TO,
          accountId: AD_ACCOUNT,
          filters: { level: 'campaign' },
        },
        {
          id: 'compare-spend',
          shape: 'compare',
          metric: 'spend',
          from: FROM,
          to: TO,
          accountId: AD_ACCOUNT,
          filters: { level: 'campaign' },
        },
      ];

      const res = await batch(panels);
      expect(res.status).toBe(200);
      const results = res.body.results;
      expect(results.every((r) => r.ok)).toBe(true);

      const byId = Object.fromEntries(results.map((r) => [r.id, r.data]));
      expect((byId['kpi-spend'] as ValueData).value).toBe(40);
      expect((byId['kpi-followers'] as ValueData).value).toBe(500);

      const [directValue, directSeries, directBreakdown, directCompare] =
        await Promise.all([
          post<ValueData>('/metrics/value', toDirectRequest(panels[0])),
          post<{ points: unknown[]; total: ValueData }>(
            '/metrics/timeseries',
            toDirectRequest(panels[2]),
          ),
          post<{ rows: unknown[]; total: ValueData }>(
            '/metrics/breakdown',
            toDirectRequest(panels[3]),
          ),
          post<{ delta: number | null; deltaPercent: number | null }>(
            '/metrics/compare',
            toDirectRequest(panels[4]),
          ),
        ]);

      expect(byId['kpi-spend']).toEqual(directValue.body);
      expect(byId['series-clicks']).toEqual(directSeries.body);
      expect(byId['break-campaign']).toEqual(directBreakdown.body);
      expect(byId['compare-spend']).toEqual(directCompare.body);
    });
  });

  describe('contagem de queries', () => {
    it('e limitada por painel (nao pelo volume de dado) e cai a zero com cache quente', async () => {
      const buildPanels = () => [
        {
          id: 'kpi-spend',
          shape: 'value',
          metric: 'spend',
          from: FROM,
          to: TO,
          accountId: GROWTH_ACCOUNT,
          filters: { level: 'campaign' },
        },
        {
          id: 'kpi-clicks',
          shape: 'value',
          metric: 'clicks',
          from: FROM,
          to: TO,
          accountId: GROWTH_ACCOUNT,
          filters: { level: 'campaign' },
        },
        {
          id: 'series-spend',
          shape: 'timeseries',
          metric: 'spend',
          from: FROM,
          to: TO,
          accountId: GROWTH_ACCOUNT,
          filters: { level: 'campaign' },
        },
        {
          id: 'break-spend',
          shape: 'breakdown',
          metric: 'spend',
          dimension: 'campaign_id',
          from: FROM,
          to: TO,
          accountId: GROWTH_ACCOUNT,
          filters: { level: 'campaign' },
        },
      ];
      // Custo esperado: 2 paineis "value" (1 query cada) + 1 "timeseries" (2) +
      // 1 "breakdown" (2) = 6. Fixo, independente de quantas campanhas existem.
      const EXPECTED_QUERIES = 6;

      await seedCampaigns(
        tenantA,
        GROWTH_ACCOUNT,
        Array.from({ length: 2 }, (_, i) => ({
          id: `g${i}`,
          spend: 10,
          clicks: 1,
          impressions: 10,
        })),
      );

      await flushDashboardCache();
      tenantDb.resetQueryCount();
      const first = await batch(buildPanels());
      expect(tenantDb.queryCount).toBe(EXPECTED_QUERIES);
      const v1 = (first.body.results[0].data as ValueData).value as number;

      // Reseeda com MUITAS campanhas a mais, mesma janela. Se a contagem
      // dependesse do volume de dado (o perigo real de N+1), ela cresceria aqui.
      await seedCampaigns(
        tenantA,
        GROWTH_ACCOUNT,
        Array.from({ length: 30 }, (_, i) => ({
          id: `g${i + 100}`,
          spend: 10,
          clicks: 1,
          impressions: 10,
        })),
      );

      await flushDashboardCache();
      tenantDb.resetQueryCount();
      const second = await batch(buildPanels());
      expect(tenantDb.queryCount).toBe(EXPECTED_QUERIES);
      const v2 = (second.body.results[0].data as ValueData).value as number;
      expect(v2).toBeGreaterThan(v1);

      // MESMO lote de novo, cache ainda quente (nao flusho): zero idas ao banco.
      tenantDb.resetQueryCount();
      const third = await batch(buildPanels());
      expect(tenantDb.queryCount).toBe(0);
      expect((third.body.results[0].data as ValueData).value).toBe(v2);
    });
  });

  describe('isolamento entre tenants via cache', () => {
    it('tenants diferentes com os MESMOS parametros nao compartilham cache', async () => {
      const panelFor = (id: string) => [
        {
          id,
          shape: 'value',
          metric: 'spend',
          from: ISO_FROM,
          to: ISO_TO,
          accountId: ISO_ACCOUNT,
          filters: { level: 'campaign' },
        },
      ];

      const resA = await batch(panelFor('kpi'), userToken);
      expect((resA.body.results[0].data as ValueData).value).toBe(111);

      // Cache do tenant A fica quente de proposito — se a chave esquecesse o
      // tenant, esta chamada do tenant B devolveria 111 (o numero de A).
      const resB = await batch(panelFor('kpi'), userTokenB);
      expect((resB.body.results[0].data as ValueData).value).toBe(222);

      const resA2 = await batch(panelFor('kpi'), userToken);
      expect((resA2.body.results[0].data as ValueData).value).toBe(111);
    });
  });

  describe('filtros dentro do lote', () => {
    it('paineis com filtros diferentes devolvem numeros diferentes na mesma resposta', async () => {
      const panels = [
        {
          id: 'f1',
          shape: 'value',
          metric: 'spend',
          from: FROM,
          to: TO,
          accountId: FILTER_ACCOUNT,
          filters: { level: 'campaign', campaign_id: 'f1' },
        },
        {
          id: 'f2',
          shape: 'value',
          metric: 'spend',
          from: FROM,
          to: TO,
          accountId: FILTER_ACCOUNT,
          filters: { level: 'campaign', campaign_id: 'f2' },
        },
        {
          id: 'total',
          shape: 'value',
          metric: 'spend',
          from: FROM,
          to: TO,
          accountId: FILTER_ACCOUNT,
          filters: { level: 'campaign' },
        },
      ];

      const res = await batch(panels);
      const byId = Object.fromEntries(
        res.body.results.map((r) => [r.id, (r.data as ValueData).value]),
      );
      expect(byId.f1).toBe(30);
      expect(byId.f2).toBe(70);
      expect(byId.total).toBe(100);
    });
  });

  describe('teto de paineis', () => {
    afterEach(() => {
      delete process.env.DASHBOARD_MAX_PANELS;
    });

    it('lote acima do teto configurado vira 400', async () => {
      process.env.DASHBOARD_MAX_PANELS = '1';
      const panels = [
        {
          id: 'a',
          shape: 'value',
          metric: 'spend',
          from: FROM,
          to: TO,
          accountId: AD_ACCOUNT,
          filters: { level: 'campaign' },
        },
        {
          id: 'b',
          shape: 'value',
          metric: 'clicks',
          from: FROM,
          to: TO,
          accountId: AD_ACCOUNT,
          filters: { level: 'campaign' },
        },
      ];

      const res = await batch(panels);
      expect(res.status).toBe(400);
    });
  });

  describe('falha parcial', () => {
    it('painel invalido nao derruba o lote — os demais continuam ok', async () => {
      const panels = [
        {
          id: 'ruim',
          shape: 'value',
          metric: 'metrica-que-nao-existe',
          from: FROM,
          to: TO,
          accountId: AD_ACCOUNT,
        },
        {
          id: 'bom',
          shape: 'value',
          metric: 'spend',
          from: FROM,
          to: TO,
          accountId: AD_ACCOUNT,
          filters: { level: 'campaign' },
        },
      ];

      const res = await batch(panels);
      expect(res.status).toBe(200);
      const byId = Object.fromEntries(res.body.results.map((r) => [r.id, r]));
      expect(byId.ruim.ok).toBe(false);
      expect(byId.ruim.error).toMatch(/metrica desconhecida/);
      expect(byId.bom.ok).toBe(true);
      expect((byId.bom.data as ValueData).value).toBe(40);
    });
  });

  describe('escopo por projeto', () => {
    it('projeto vinculado recorta para as fontes vinculadas; projeto sem vinculo devolve vazio', async () => {
      const scoped = await batch([
        {
          id: 'a',
          shape: 'value',
          metric: 'spend',
          from: FROM,
          to: TO,
          projectId: scopedProject,
          filters: { level: 'campaign' },
        },
      ]);
      expect((scoped.body.results[0].data as ValueData).value).toBe(40);

      const empty = await batch([
        {
          id: 'a',
          shape: 'value',
          metric: 'spend',
          from: FROM,
          to: TO,
          projectId: emptyProject,
          filters: { level: 'campaign' },
        },
      ]);
      const emptyData = empty.body.results[0].data as ValueData;
      expect(emptyData.value).toBeNull();
      expect(emptyData.warnings.join(' ')).toMatch(/sem fontes vinculadas/);
    });

    it('escopo do MESMO projectId em 2 paineis e resolvido uma unica vez (memoizado)', async () => {
      tenantDb.resetQueryCount();
      const res = await batch([
        {
          id: 'spend',
          shape: 'value',
          metric: 'spend',
          from: FROM,
          to: TO,
          projectId: scopedProject,
          filters: { level: 'campaign' },
        },
        {
          id: 'clicks',
          shape: 'value',
          metric: 'clicks',
          from: FROM,
          to: TO,
          projectId: scopedProject,
          filters: { level: 'campaign' },
        },
      ]);
      expect(res.body.results.every((r) => r.ok)).toBe(true);
      // 2 paineis "value" (1 query cada) + escopo resolvido 1x (2 queries:
      // assertProject + select). Se NAO fosse memoizado seriam 2+4=6.
      expect(tenantDb.queryCount).toBe(4);
    });
  });
});
