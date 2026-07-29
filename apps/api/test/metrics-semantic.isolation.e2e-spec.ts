import { Pool } from 'pg';
import { projectMetricSources } from '../src/db/schema';
import { TenantDbService } from '../src/db/tenant-db.service';
import { MetricsSinkService } from '../src/etl/metrics-sink.service';
import { MetricQueryService } from '../src/metrics/metric-query.service';
import { ProjectScopeService } from '../src/metrics/project-scope.service';

// Isolamento por tenant NA CAMADA DE DADOS da camada semantica (F2-T7).
//
// REGRA DESTE ARQUIVO (mesma da etl.isolation.e2e-spec.ts): os asserts negativos
// consultam a tabela CRUA sob `withTenant`, SEM WHERE de tenant. Passar por um
// metodo de servico que ja filtra faria o teste passar mesmo com a policy
// ausente — aqui quem precisa filtrar e a RLS.
//
// A camada semantica acrescenta um risco proprio ao que a F2-T2 ja provou: ela
// monta SQL a mao (CTEs, `array_agg`, `dimensions ->>`), fora do query builder.
// Se uma dessas consultas escapasse da policy, o vazamento seria de NUMERO
// AGREGADO — que ninguem percebe olhando. Dai os testes irem ate o resultado da
// consulta, e nao so ate o SELECT cru.
//
// Requer o docker compose (Postgres com TimescaleDB) de pe + migrations.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const APP_DATABASE_URL =
  process.env.APP_DATABASE_URL ??
  'postgresql://app_user:app-change-me@localhost:5432/crm_ia';

jest.setTimeout(30000);

function rootMessage(error: unknown): string {
  let current: unknown = error;
  let message = String(error);
  const seen = new Set<unknown>();
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    message = current.message;
    current = current.cause;
  }
  return message;
}

async function expectRejection(
  promise: Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).not.toBeNull();
  expect(rootMessage(error)).toMatch(pattern);
}

const DAY = new Date('2026-06-01T00:00:00Z');
const FROM = new Date('2026-06-01T00:00:00Z');
const TO = new Date('2026-06-02T00:00:00Z');
const ACCOUNT = 'act_iso';
const LEVEL = { level: 'campaign' };

describe('Camada semantica — isolamento por tenant', () => {
  let admin: Pool;
  let appPool: Pool;
  let tenantDb: TenantDbService;
  let sink: MetricsSinkService;
  let metrics: MetricQueryService;
  let scopes: ProjectScopeService;

  let tenantA: string;
  let tenantB: string;
  let projectA: string;
  let projectB: string;

  async function cleanup(): Promise<void> {
    const owned = `(SELECT id FROM tenants WHERE slug LIKE 'sem-iso-%')`;
    await admin.query(`DELETE FROM metric_points WHERE tenant_id IN ${owned}`);
    await admin.query(
      `DELETE FROM project_metric_sources WHERE tenant_id IN ${owned}`,
    );
    await admin.query(`DELETE FROM projects WHERE tenant_id IN ${owned}`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'sem-iso-%'`);
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    appPool = new Pool({ connectionString: APP_DATABASE_URL });
    tenantDb = new TenantDbService();
    sink = new MetricsSinkService(tenantDb);
    metrics = new MetricQueryService(tenantDb);
    scopes = new ProjectScopeService(tenantDb);
    await cleanup();

    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('Sem Iso A', 'sem-iso-a'), ('Sem Iso B', 'sem-iso-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seeded.rows[0].id, seeded.rows[1].id];

    const projects = await admin.query<{ id: string }>(
      `INSERT INTO projects (tenant_id, name) VALUES ($1, 'Projeto do A'), ($2, 'Projeto do B')
       RETURNING id`,
      [tenantA, tenantB],
    );
    [projectA, projectB] = [projects.rows[0].id, projects.rows[1].id];

    // MESMA fonte, MESMA conta, MESMO dia nos dois tenants — de proposito. Se o
    // isolamento falhasse, os numeros se somariam em vez de sumirem, que e a
    // falha mais dificil de notar num dashboard.
    for (const [tenant, clicks, impressions] of [
      [tenantA, 10, 1000],
      [tenantB, 999, 99_000],
    ] as const) {
      await sink.upsert(
        tenant,
        { source: 'meta_ads', accountId: ACCOUNT, granularity: 'day' },
        [
          { metric: 'clicks', value: clicks, ts: DAY, dimensions: LEVEL },
          {
            metric: 'impressions',
            value: impressions,
            ts: DAY,
            dimensions: LEVEL,
          },
        ],
      );
    }

    await scopes.replace(tenantA, projectA, [
      { source: 'meta_ads', accountId: ACCOUNT },
    ]);
  });

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await appPool.end();
    await tenantDb.onModuleDestroy();
  });

  // --- RLS medida na tabela crua ---

  it('o vinculo do A e invisivel para o B num SELECT sem WHERE', async () => {
    const aRows = await tenantDb.withTenant(tenantA, (tx) =>
      tx.select().from(projectMetricSources),
    );
    const bRows = await tenantDb.withTenant(tenantB, (tx) =>
      tx.select().from(projectMetricSources),
    );
    expect(aRows).toHaveLength(1);
    expect(bRows).toHaveLength(0);
  });

  it('sem contexto de tenant, o app_user le zero vinculos (fail-closed)', async () => {
    const rows = await appPool.query('SELECT * FROM project_metric_sources');
    expect(rows.rows).toHaveLength(0);
  });

  it('WITH CHECK: B nao consegue gravar vinculo carimbado com o tenant do A', async () => {
    await expectRejection(
      tenantDb.withTenant(tenantB, (tx) =>
        tx.insert(projectMetricSources).values({
          tenantId: tenantA, // <- o ponto do teste
          projectId: projectA,
          source: 'meta_ads',
          accountId: ACCOUNT,
        }),
      ),
      /row-level security/i,
    );
  });

  // --- Isolamento do RESULTADO das consultas agregadas ---

  it('o total do A e so o do A (o B tem 100x os mesmos numeros)', async () => {
    const a = await metrics.timeseries(tenantA, {
      metric: 'ctr',
      from: FROM,
      to: TO,
      filters: LEVEL,
    });
    const b = await metrics.timeseries(tenantB, {
      metric: 'ctr',
      from: FROM,
      to: TO,
      filters: LEVEL,
    });

    expect(a.total.components).toEqual({ clicks: 10, impressions: 1000 });
    expect(b.total.components).toEqual({ clicks: 999, impressions: 99_000 });
    // Se a policy escapasse na CTE, o denominador do A seria 100.000.
    expect(a.total.value).toBeCloseTo(1, 6);
  });

  it('o breakdown do A nao lista as linhas do B', async () => {
    const rows = await metrics.breakdown(tenantA, {
      metric: 'clicks',
      from: FROM,
      to: TO,
      filters: LEVEL,
      breakdown: 'account_id',
    });
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].value).toBe(10);
  });

  it('a comparacao de periodos tambem e escopada nos dois lados', async () => {
    const result = await metrics.compare(
      tenantA,
      { metric: 'clicks', from: FROM, to: TO, filters: LEVEL },
      undefined,
    );
    expect(result.current.value).toBe(10);
    // O periodo anterior nao tem dado nenhum — nem do A, nem vazado do B.
    expect(result.previous.value).toBeNull();
  });

  // 🔒 O escopo por projeto e mais um WHERE, nao uma fronteira: quem isola
  // continua sendo a RLS. Este teste prova que usar o id de um projeto ALHEIO
  // nao alcanca nada.
  it('o id de um projeto de outro tenant nao existe para quem pergunta', async () => {
    await expect(scopes.resolve(tenantA, projectB)).rejects.toThrow(
      /nao encontrado/i,
    );
  });

  it('vincular a conta do outro tenant nao traz os dados dele', async () => {
    // O B vincula EXATAMENTE a mesma (fonte, conta) do A. O escopo bate, mas os
    // pontos continuam sendo os do B.
    await scopes.replace(tenantB, projectB, [
      { source: 'meta_ads', accountId: ACCOUNT },
    ]);

    const result = await metrics.timeseries(
      tenantB,
      { metric: 'clicks', from: FROM, to: TO, filters: LEVEL },
      { scope: await scopes.resolve(tenantB, projectB) },
    );
    expect(result.total.value).toBe(999);
  });
});
