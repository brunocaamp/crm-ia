import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApp } from '../src/app.config';
import { AppModule } from '../src/app.module';
import { Role } from '../src/authz/role';
import { EtlConsumer } from '../src/etl/etl.consumer';
import { MetricsSinkService } from '../src/etl/metrics-sink.service';

// e2e da camada semantica de metricas (F2-T7). Prova os criterios de aceite do
// card contra Postgres+TimescaleDB de verdade:
//
//  1. a mesma metrica devolve o MESMO valor por qualquer caminho (serie,
//     breakdown, comparacao) — e um valor DIFERENTE da armadilha (media das
//     razoes diarias), que e o que este card existe para fechar;
//  2. breakdown e comparacao de periodos funcionam;
//  3. escopo por projeto e fail-closed;
//  4. isolamento por tenant (o arquivo `.isolation.` cobre a policy crua).
//
// A ingestao aqui e feita direto pelo MetricsSinkService: o card e sobre LER a
// serie, e passar por adapter/HTTP so acrescentaria ruido ao seed.
// Requer o docker compose (Postgres com TimescaleDB + Redis) + migrations.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

const META = 'meta_ads';
const GSC = 'gsc';
const INSTAGRAM = 'instagram_insights';
const AD_ACCOUNT = 'act_770';
const SITE = 'sc-domain:exemplo-f2t7.com';
const IG_A = 'ig-770-a';
const IG_B = 'ig-770-b';

// Periodo anterior [06-01, 06-03) e atual [06-03, 06-05).
const PREV_FROM = '2026-06-01T00:00:00.000Z';
const CURR_FROM = '2026-06-03T00:00:00.000Z';
const CURR_TO = '2026-06-05T00:00:00.000Z';

const day = (iso: string) => new Date(iso);
const D1 = day('2026-06-01T00:00:00.000Z');
const D2 = day('2026-06-02T00:00:00.000Z');
const D3 = day('2026-06-03T00:00:00.000Z');
const D4 = day('2026-06-04T00:00:00.000Z');

// Os numeros do seed foram escolhidos para que a armadilha APAREÇA: os dois
// dias do periodo atual tem denominadores bem diferentes (800 x 1800
// impressoes), entao a media das razoes diarias diverge da razao das somas.
//
// Periodo atual, nivel campanha: 55 cliques / 2600 impressoes / R$ 490.
const CURRENT_CLICKS = 55;
const CURRENT_IMPRESSIONS = 2600;
const CURRENT_SPEND = 490;
const CURRENT_CTR = (CURRENT_CLICKS / CURRENT_IMPRESSIONS) * 100; // 2.1154 %
// Periodo anterior: 47 / 2200 / R$ 470.
const PREVIOUS_CLICKS = 47;
const PREVIOUS_IMPRESSIONS = 2200;
const PREVIOUS_SPEND = 470;
const PREVIOUS_CTR = (PREVIOUS_CLICKS / PREVIOUS_IMPRESSIONS) * 100; // 2.1364 %
// A resposta ERRADA: (5.0 % + 0.8333 %) / 2.
const CTR_TRAP = (5 + (15 / 1800) * 100) / 2; // 2.9167 %

const CURRENT_LEADS = 15;

jest.setTimeout(60000);

interface Tokens {
  accessToken: string;
}

interface ValueBody {
  value: number | null;
  components: Record<string, number | null>;
  sources: string[];
  warnings?: string[];
}

interface TimeseriesBody extends ValueBody {
  points: Array<{
    ts: string;
    value: number | null;
    components: Record<string, number>;
  }>;
  total: ValueBody;
  warnings: string[];
}

interface BreakdownBody {
  dimension: string;
  rows: Array<{
    key: string | null;
    value: number | null;
    components: Record<string, number>;
  }>;
  total: ValueBody;
  warnings: string[];
}

interface CompareBody {
  current: ValueBody & { from: string; to: string };
  previous: ValueBody & { from: string; to: string };
  delta: number | null;
  deltaPercent: number | null;
}

describe('Camada semantica de metricas (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let sink: MetricsSinkService;
  let tenantA: string;
  let tenantB: string;
  let userToken: string;
  let managerToken: string;
  let scopedProject: string;
  let emptyProject: string;

  async function cleanup(): Promise<void> {
    const owned = `(SELECT id FROM tenants WHERE slug LIKE 'sem-e2e-%')`;
    await admin.query(`DELETE FROM metric_points WHERE tenant_id IN ${owned}`);
    await admin.query(
      `DELETE FROM project_metric_sources WHERE tenant_id IN ${owned}`,
    );
    await admin.query(`DELETE FROM projects WHERE tenant_id IN ${owned}`);
    await admin.query(`DELETE FROM memberships WHERE tenant_id IN ${owned}`);
    await admin.query(`DELETE FROM users WHERE email LIKE 'sem-e2e-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'sem-e2e-%'`);
  }

  async function tokenForRole(tenantId: string, role: Role): Promise<string> {
    const email = `sem-e2e-${role}-${randomUUID()}@example.com`;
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

  function post<T>(path: string, body: unknown, token = userToken) {
    return request(app.getHttpServer())
      .post(path)
      .set('Authorization', auth(token))
      .send(body) as unknown as Promise<{ body: T; status: number }>;
  }

  // Seed do lado pago: cada dia tem as campanhas E a linha de conta. A linha de
  // conta e o mesmo dinheiro somado — e exatamente por isso que a camada exige
  // `level` fixado (ver o teste de contagem dupla).
  async function seedPaid(tenantId: string): Promise<void> {
    const campaign = (
      ts: Date,
      id: string,
      impressions: number,
      clicks: number,
      spend: number,
    ) =>
      [
        { metric: 'impressions', value: impressions },
        { metric: 'clicks', value: clicks },
        { metric: 'spend', value: spend },
      ].map((point) => ({
        ...point,
        ts,
        dimensions: { level: 'campaign', campaign_id: id },
      }));

    const account = (
      ts: Date,
      impressions: number,
      clicks: number,
      spend: number,
    ) =>
      [
        { metric: 'impressions', value: impressions },
        { metric: 'clicks', value: clicks },
        { metric: 'spend', value: spend },
      ].map((point) => ({ ...point, ts, dimensions: { level: 'account' } }));

    const leads = (ts: Date, id: string, value: number, type = 'lead') => [
      {
        metric: 'actions',
        value,
        ts,
        dimensions: { level: 'campaign', campaign_id: id, action_type: type },
      },
    ];

    await sink.upsert(
      tenantId,
      { source: META, accountId: AD_ACCOUNT, granularity: 'day' },
      [
        // Periodo anterior.
        ...campaign(D1, 'c1', 1000, 10, 100),
        ...campaign(D1, 'c2', 100, 5, 50),
        ...account(D1, 1100, 15, 150),
        ...campaign(D2, 'c1', 900, 30, 300),
        ...campaign(D2, 'c2', 200, 2, 20),
        ...account(D2, 1100, 32, 320),
        // Periodo atual — dia 3 com 800 impressoes, dia 4 com 1800.
        ...campaign(D3, 'c1', 500, 25, 250),
        ...campaign(D3, 'c2', 300, 15, 90),
        ...account(D3, 800, 40, 340),
        ...campaign(D4, 'c1', 1700, 14, 140),
        ...campaign(D4, 'c2', 100, 1, 10),
        ...account(D4, 1800, 15, 150),
        // Conversoes por tipo.
        ...leads(D3, 'c1', 4),
        ...leads(D3, 'c2', 2),
        ...leads(D4, 'c1', 6),
        ...leads(D4, 'c2', 3),
        ...leads(D3, 'c1', 1, 'purchase'),
      ],
    );
  }

  // Busca organica: duas queries com volumes muito diferentes, para a posicao
  // media ponderada divergir da media simples.
  async function seedSearch(tenantId: string): Promise<void> {
    const row = (
      ts: Date,
      term: string,
      impressions: number,
      position: number,
      clicks: number,
    ) =>
      [
        { metric: 'impressions', value: impressions },
        { metric: 'position', value: position },
        { metric: 'clicks', value: clicks },
      ].map((point) => ({
        ...point,
        ts,
        dimensions: { level: 'query', query: term },
      }));

    await sink.upsert(
      tenantId,
      { source: GSC, accountId: SITE, granularity: 'day' },
      [
        ...row(D3, 'agencia', 1000, 3, 50),
        ...row(D3, 'trafego pago', 100, 20, 1),
      ],
    );
  }

  // Gauge: duas contas, dois dias. O total do periodo e "ultimo de cada conta,
  // somados" — nunca a soma dos dias.
  async function seedFollowers(tenantId: string): Promise<void> {
    for (const [account, d3, d4] of [
      [IG_A, 1000, 1100],
      [IG_B, 500, 550],
    ] as const) {
      await sink.upsert(
        tenantId,
        { source: INSTAGRAM, accountId: account, granularity: 'day' },
        [
          {
            metric: 'followers',
            value: d3,
            ts: D3,
            dimensions: { level: 'account' },
          },
          {
            metric: 'followers',
            value: d4,
            ts: D4,
            dimensions: { level: 'account' },
          },
        ],
      );
    }
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();
    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('Semantic A', 'sem-e2e-a'), ('Semantic B', 'sem-e2e-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seeded.rows[0].id, seeded.rows[1].id];

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      // Este arquivo nao enfileira job nenhum; o consumer so competiria pelo
      // grupo `etl-worker` com os outros processos e2e.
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

    userToken = await tokenForRole(tenantA, Role.USER);
    managerToken = await tokenForRole(tenantA, Role.MANAGER);

    await seedPaid(tenantA);
    await seedSearch(tenantA);
    await seedFollowers(tenantA);
    // Tenant B tem a MESMA conta e os mesmos dias, com numeros diferentes: se
    // algum caminho vazasse, o valor mudaria.
    await seedPaid(tenantB);

    const projects = await admin.query<{ id: string }>(
      `INSERT INTO projects (tenant_id, name) VALUES ($1, 'Cliente com fonte'), ($1, 'Cliente sem fonte')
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

  const paidWindow = {
    from: CURR_FROM,
    to: CURR_TO,
    filters: { level: 'campaign' },
  };

  describe('catalogo (o "Explain this metric" do lado dos dados)', () => {
    it('lista as metricas com formula, dimensoes e fontes', async () => {
      const res = await request(app.getHttpServer())
        .get('/metrics/catalog')
        .set('Authorization', auth(userToken))
        .expect(200);

      const body = res.body as {
        metrics: Array<{ id: string; formula: string; available: boolean }>;
      };
      const ctr = body.metrics.find((metric) => metric.id === 'ctr');
      expect(ctr?.formula).toBe('clicks / impressions × 100');
    });

    it('explica uma metrica especifica; desconhecida da 404', async () => {
      const res = await request(app.getHttpServer())
        .get('/metrics/catalog/cpa')
        .set('Authorization', auth(userToken))
        .expect(200);
      expect(
        (res.body as { requiresDimension: string[] }).requiresDimension,
      ).toContain('action_type');

      await request(app.getHttpServer())
        .get('/metrics/catalog/cpl')
        .set('Authorization', auth(userToken))
        .expect(404);
    });
  });

  // 🔴 O CRITERIO CENTRAL DO CARD.
  describe('a mesma metrica pelo mesmo numero, por qualquer caminho', () => {
    it('serie, breakdown e comparacao concordam — e discordam da media das razoes', async () => {
      const series = await post<TimeseriesBody>('/metrics/timeseries', {
        metric: 'ctr',
        ...paidWindow,
      });
      const breakdown = await post<BreakdownBody>('/metrics/breakdown', {
        metric: 'ctr',
        ...paidWindow,
        dimension: 'campaign_id',
      });
      const compare = await post<CompareBody>('/metrics/compare', {
        metric: 'ctr',
        ...paidWindow,
      });

      expect(series.body.total.value).toBeCloseTo(CURRENT_CTR, 6);
      expect(breakdown.body.total.value).toBeCloseTo(CURRENT_CTR, 6);
      expect(compare.body.current.value).toBeCloseTo(CURRENT_CTR, 6);

      // A armadilha: a media dos CTRs diarios da OUTRO numero. Se algum caminho
      // dividisse antes de somar, cairia aqui.
      const dailyAverage =
        series.body.points.reduce((sum, point) => sum + (point.value ?? 0), 0) /
        series.body.points.length;
      expect(dailyAverage).toBeCloseTo(CTR_TRAP, 6);
      expect(Math.abs(dailyAverage - CURRENT_CTR)).toBeGreaterThan(0.5);
    });

    it('os componentes do breakdown recompoem exatamente o total', async () => {
      const { body } = await post<BreakdownBody>('/metrics/breakdown', {
        metric: 'ctr',
        ...paidWindow,
        dimension: 'campaign_id',
      });

      const clicks = body.rows.reduce((s, r) => s + r.components.clicks, 0);
      const impressions = body.rows.reduce(
        (s, r) => s + r.components.impressions,
        0,
      );
      expect(clicks).toBe(CURRENT_CLICKS);
      expect(impressions).toBe(CURRENT_IMPRESSIONS);
      expect((clicks / impressions) * 100).toBeCloseTo(
        body.total.value as number,
        6,
      );
    });

    it('a resposta carrega os numeros que entraram na conta', async () => {
      const { body } = await post<TimeseriesBody>('/metrics/timeseries', {
        metric: 'ctr',
        ...paidWindow,
      });
      expect(body.total.components).toEqual({
        clicks: CURRENT_CLICKS,
        impressions: CURRENT_IMPRESSIONS,
      });
      expect(body.total.sources).toEqual([META]);
    });
  });

  // 🔴 Sem fixar o nivel, a linha de conta soma junto com as campanhas e o
  // investimento aparece DOBRADO — com cara de numero certo.
  describe('contagem dupla por nivel', () => {
    it('exige `level` fixado, com o motivo no erro', async () => {
      const res = await post('/metrics/timeseries', {
        metric: 'spend',
        from: CURR_FROM,
        to: CURR_TO,
      });
      expect(res.status).toBe(400);
    });

    it('nivel campanha e nivel conta dao o mesmo total (e nao a soma dos dois)', async () => {
      const campaign = await post<TimeseriesBody>('/metrics/timeseries', {
        metric: 'spend',
        ...paidWindow,
      });
      const account = await post<TimeseriesBody>('/metrics/timeseries', {
        metric: 'spend',
        from: CURR_FROM,
        to: CURR_TO,
        filters: { level: 'account' },
      });

      expect(campaign.body.total.value).toBeCloseTo(CURRENT_SPEND, 6);
      expect(account.body.total.value).toBeCloseTo(CURRENT_SPEND, 6);
    });

    it('quebrar POR nivel tambem satisfaz a exigencia (uma linha por nivel)', async () => {
      const { body } = await post<BreakdownBody>('/metrics/breakdown', {
        metric: 'spend',
        from: CURR_FROM,
        to: CURR_TO,
        dimension: 'level',
      });
      const byLevel = new Map(body.rows.map((row) => [row.key, row.value]));
      expect(byLevel.get('campaign')).toBeCloseTo(CURRENT_SPEND, 6);
      expect(byLevel.get('account')).toBeCloseTo(CURRENT_SPEND, 6);
    });
  });

  // 🔴 O filtro vale POR COMPONENTE: `action_type` recorta as acoes e deixa o
  // investimento inteiro. E a definicao de custo por lead.
  describe('CPA/CPL: filtro por componente', () => {
    it('usa o investimento INTEIRO dividido pelas acoes do tipo pedido', async () => {
      const { body } = await post<TimeseriesBody>('/metrics/timeseries', {
        metric: 'cpa',
        from: CURR_FROM,
        to: CURR_TO,
        filters: { level: 'campaign', action_type: 'lead' },
      });

      expect(body.total.components).toEqual({
        spend: CURRENT_SPEND,
        actions: CURRENT_LEADS,
      });
      expect(body.total.value).toBeCloseTo(CURRENT_SPEND / CURRENT_LEADS, 6);
    });

    it('outro action_type muda o denominador, nunca o investimento', async () => {
      const { body } = await post<TimeseriesBody>('/metrics/timeseries', {
        metric: 'cpa',
        from: CURR_FROM,
        to: CURR_TO,
        filters: { level: 'campaign', action_type: 'purchase' },
      });
      expect(body.total.components.spend).toBeCloseTo(CURRENT_SPEND, 6);
      expect(body.total.components.actions).toBe(1);
    });

    it('sem action_type e recusado (somar tipos conta o mesmo evento 2x)', async () => {
      const res = await post('/metrics/timeseries', {
        metric: 'cpa',
        ...paidWindow,
      });
      expect(res.status).toBe(400);
    });

    it('quebrar cpa por action_type e recusado (nao ha como ratear o spend)', async () => {
      const res = await post('/metrics/breakdown', {
        metric: 'cpa',
        ...paidWindow,
        dimension: 'action_type',
      });
      expect(res.status).toBe(400);
    });
  });

  describe('agregacoes que nao sao soma', () => {
    it('posicao media sai ponderada por impressoes, nao pela media simples', async () => {
      const { body } = await post<TimeseriesBody>('/metrics/timeseries', {
        metric: 'position',
        from: CURR_FROM,
        to: CURR_TO,
        filters: { level: 'query' },
      });

      // (3×1000 + 20×100) / 1100
      expect(body.total.value).toBeCloseTo(5000 / 1100, 6);
      // A media simples daria 11.5 — mais que o dobro.
      expect(body.total.value).toBeLessThan(6);
    });

    it('seguidores somam ENTRE contas o ultimo valor de cada uma', async () => {
      const { body } = await post<TimeseriesBody>('/metrics/timeseries', {
        metric: 'followers',
        from: CURR_FROM,
        to: CURR_TO,
        filters: { level: 'account' },
      });

      // 1100 + 550, e nao (1000+1100) + (500+550).
      expect(body.total.value).toBe(1650);
    });

    it('cada dia da serie mantem o proprio valor do gauge', async () => {
      const { body } = await post<TimeseriesBody>('/metrics/timeseries', {
        metric: 'followers',
        from: CURR_FROM,
        to: CURR_TO,
        filters: { level: 'account' },
      });
      expect(body.points.map((point) => point.value)).toEqual([1500, 1650]);
    });
  });

  describe('comparacao entre periodos', () => {
    it('deriva a janela anterior de mesma duracao e calcula delta', async () => {
      const { body } = await post<CompareBody>('/metrics/compare', {
        metric: 'spend',
        ...paidWindow,
      });

      expect(body.previous.from).toBe(PREV_FROM);
      expect(body.previous.to).toBe(CURR_FROM);
      expect(body.current.value).toBeCloseTo(CURRENT_SPEND, 6);
      expect(body.previous.value).toBeCloseTo(PREVIOUS_SPEND, 6);
      expect(body.delta).toBeCloseTo(CURRENT_SPEND - PREVIOUS_SPEND, 6);
      expect(body.deltaPercent).toBeCloseTo(
        ((CURRENT_SPEND - PREVIOUS_SPEND) / PREVIOUS_SPEND) * 100,
        6,
      );
    });

    it('compara razoes pelo caminho certo dos dois lados', async () => {
      const { body } = await post<CompareBody>('/metrics/compare', {
        metric: 'ctr',
        ...paidWindow,
      });
      expect(body.current.value).toBeCloseTo(CURRENT_CTR, 6);
      expect(body.previous.value).toBeCloseTo(PREVIOUS_CTR, 6);
      expect(body.previous.components).toEqual({
        clicks: PREVIOUS_CLICKS,
        impressions: PREVIOUS_IMPRESSIONS,
      });
    });

    it('periodo anterior explicito e respeitado', async () => {
      const { body } = await post<CompareBody>('/metrics/compare', {
        metric: 'clicks',
        ...paidWindow,
        previous: { from: PREV_FROM, to: '2026-06-02T00:00:00.000Z' },
      });
      expect(body.previous.value).toBe(15);
    });

    // Base zero nao tem variacao percentual definida — devolver Infinity seria
    // pior do que dizer "nao da para calcular".
    it('base zero devolve deltaPercent nulo, nunca Infinity', async () => {
      const { body } = await post<CompareBody>('/metrics/compare', {
        metric: 'spend',
        ...paidWindow,
        previous: {
          from: '2025-01-01T00:00:00.000Z',
          to: '2025-01-03T00:00:00.000Z',
        },
      });
      expect(body.previous.value).toBeNull();
      expect(body.deltaPercent).toBeNull();
    });
  });

  describe('breakdown', () => {
    it('ordena por valor e respeita o limite', async () => {
      const { body } = await post<BreakdownBody>('/metrics/breakdown', {
        metric: 'spend',
        ...paidWindow,
        dimension: 'campaign_id',
        limit: 1,
      });
      expect(body.rows).toHaveLength(1);
      expect(body.rows[0].key).toBe('c1');
    });

    it('ordem crescente serve a posicao media (menor e melhor)', async () => {
      const { body } = await post<BreakdownBody>('/metrics/breakdown', {
        metric: 'position',
        from: CURR_FROM,
        to: CURR_TO,
        filters: { level: 'query' },
        dimension: 'query',
        order: 'asc',
      });
      expect(body.rows.map((row) => row.key)).toEqual([
        'agencia',
        'trafego pago',
      ]);
    });

    it('quebrar por `source` compara pago e organico na mesma coluna', async () => {
      const { body } = await post<BreakdownBody>('/metrics/breakdown', {
        metric: 'clicks',
        from: CURR_FROM,
        to: CURR_TO,
        dimension: 'source',
        filters: { level: 'campaign' },
      });
      expect(body.rows.map((row) => row.key)).toEqual([META]);
    });
  });

  describe('metrica definida mas sem fonte', () => {
    it('roas devolve nulo com aviso — nunca zero', async () => {
      const { body } = await post<TimeseriesBody>('/metrics/timeseries', {
        metric: 'roas',
        from: CURR_FROM,
        to: CURR_TO,
        filters: { level: 'campaign', action_type: 'purchase' },
      });

      expect(body.total.value).toBeNull();
      expect(body.warnings.join(' ')).toContain('nenhuma fonte ingerida');
    });
  });

  // 🔒 Fail-closed: projeto sem vinculo nao vira "sem escopo, entao tudo".
  describe('escopo por projeto', () => {
    it('projeto com fonte vinculada devolve os dados daquela fonte', async () => {
      const { body } = await post<TimeseriesBody>('/metrics/timeseries', {
        metric: 'spend',
        ...paidWindow,
        projectId: scopedProject,
      });
      expect(body.total.value).toBeCloseTo(CURRENT_SPEND, 6);
    });

    it('projeto SEM vinculo devolve vazio, nao o tenant inteiro', async () => {
      const { body } = await post<TimeseriesBody>('/metrics/timeseries', {
        metric: 'spend',
        ...paidWindow,
        projectId: emptyProject,
      });
      expect(body.total.value).toBeNull();
      expect(body.points).toHaveLength(0);
      expect(body.warnings.join(' ')).toContain('projeto sem fontes');
    });

    it('o vinculo e por (fonte, conta): outra fonte fica de fora', async () => {
      const { body } = await post<TimeseriesBody>('/metrics/timeseries', {
        metric: 'position',
        from: CURR_FROM,
        to: CURR_TO,
        filters: { level: 'query' },
        projectId: scopedProject,
      });
      expect(body.total.value).toBeNull();
    });

    it('mudar o escopo exige manager; ler basta user', async () => {
      await request(app.getHttpServer())
        .put(`/projects/${scopedProject}/metric-sources`)
        .set('Authorization', auth(userToken))
        .send({ sources: [] })
        .expect(403);

      await request(app.getHttpServer())
        .get(`/projects/${scopedProject}/metric-sources`)
        .set('Authorization', auth(userToken))
        .expect(200);
    });
  });

  describe('isolamento por tenant no caminho HTTP', () => {
    it('o tenant B nao ve os pontos do tenant A (mesma conta, outro numero)', async () => {
      const bToken = await tokenForRole(tenantB, Role.USER);
      const res = await request(app.getHttpServer())
        .post('/metrics/timeseries')
        .set('Authorization', auth(bToken))
        .send({
          metric: 'position',
          from: CURR_FROM,
          to: CURR_TO,
          filters: { level: 'query' },
        })
        .expect(200);

      // O tenant B so recebeu o seed pago: a serie organica do A nao aparece.
      expect((res.body as TimeseriesBody).total.value).toBeNull();
    });

    it('vincular um projeto de outro tenant da 404 (nem existe para ele)', async () => {
      await request(app.getHttpServer())
        .get(`/projects/${scopedProject}/metric-sources`)
        .set('Authorization', auth(await tokenForRole(tenantB, Role.MANAGER)))
        .expect(404);
    });
  });
});
