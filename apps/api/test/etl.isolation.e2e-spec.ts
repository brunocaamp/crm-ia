import { Pool } from 'pg';
import { etlJobs, metricPoints } from '../src/db/schema';
import { TenantDbService } from '../src/db/tenant-db.service';
import { EtlJobsService } from '../src/etl/etl-jobs.service';
import { MetricsSinkService } from '../src/etl/metrics-sink.service';

// Isolamento por tenant NA CAMADA DE DADOS do ETL (F2-T2), incluindo a
// hypertable do Timescale — RLS em hypertable precisa ser PROVADA, nao suposta
// (a politica vive na tabela-pai e os chunks nascem depois, sem RLS propria).
//
// REGRA DESTE ARQUIVO: os asserts negativos consultam a tabela CRUA sob
// `withTenant`, SEM WHERE de tenant. Passar por MetricsSinkService.query nao
// provaria nada — aquele metodo tem WHERE proprio e o assert passaria mesmo com
// a policy ausente. Aqui quem filtra tem que ser a RLS.
//
// Requer o docker compose (Postgres com TimescaleDB) de pe + migrations.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
// Mesma conexao que o app usa em producao (sujeita a RLS) — o oposto da URL de
// owner, que ignora policy.
const APP_DATABASE_URL =
  process.env.APP_DATABASE_URL ??
  'postgresql://app_user:app-change-me@localhost:5432/crm_ia';

jest.setTimeout(30000);

// O Drizzle embrulha o erro do driver ("Failed query: ..."); a mensagem do
// Postgres (com "row-level security") fica em `cause`. Mesmo helper de
// rls-isolation.e2e-spec.ts.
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

const WINDOW_START = new Date('2026-06-01T00:00:00Z');
const WINDOW_END = new Date('2026-06-02T00:00:00Z');

describe('ETL tenant isolation (data layer + hypertable)', () => {
  let admin: Pool;
  let appPool: Pool;
  let tenantDb: TenantDbService;
  let sink: MetricsSinkService;
  let jobs: EtlJobsService;

  let tenantA: string;
  let tenantB: string;

  async function cleanup(): Promise<void> {
    await admin.query(
      `DELETE FROM metric_points WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'etl-iso-%')`,
    );
    await admin.query(
      `DELETE FROM etl_jobs WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'etl-iso-%')`,
    );
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'etl-iso-%'`);
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    appPool = new Pool({ connectionString: APP_DATABASE_URL });
    tenantDb = new TenantDbService();
    sink = new MetricsSinkService(tenantDb);
    jobs = new EtlJobsService(tenantDb);
    await cleanup();

    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('ETL Iso A', 'etl-iso-a'), ('ETL Iso B', 'etl-iso-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seeded.rows[0].id, seeded.rows[1].id];

    await sink.upsert(
      tenantA,
      { source: 'fake', accountId: 'acc-A', granularity: 'day' },
      [
        {
          metric: 'impressions',
          value: 1000,
          ts: WINDOW_START,
          dimensions: { campaign_id: 'camp-do-A' },
        },
      ],
    );
    await jobs.enqueue(tenantA, {
      source: 'fake',
      accountId: 'acc-A',
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      granularity: 'day',
    });
  });

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await appPool.end();
    await tenantDb.onModuleDestroy();
  });

  // --- RLS medida na tabela crua (sem WHERE de aplicacao) ---

  it('tenant A le a propria metrica na hypertable crua (controle positivo)', async () => {
    const rows = await tenantDb.withTenant(tenantA, (tx) =>
      tx.select().from(metricPoints),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].tenantId).toBe(tenantA);
    expect(rows[0].dimensions).toEqual({ campaign_id: 'camp-do-A' });
  });

  it('RLS vale na HYPERTABLE: B faz SELECT sem WHERE e ve zero linhas de A', async () => {
    // Sem WHERE de tenant: se a policy nao valesse para os chunks, a linha do A
    // apareceria aqui. E este assert que sustenta a afirmacao do CLAUDE.md.
    const rows = await tenantDb.withTenant(tenantB, (tx) =>
      tx.select().from(metricPoints),
    );
    expect(rows).toHaveLength(0);
  });

  it('tenant B faz SELECT sem WHERE em etl_jobs e ve zero linhas de A', async () => {
    const aRows = await tenantDb.withTenant(tenantA, (tx) =>
      tx.select().from(etlJobs),
    );
    const bRows = await tenantDb.withTenant(tenantB, (tx) =>
      tx.select().from(etlJobs),
    );
    expect(aRows).toHaveLength(1);
    expect(bRows).toHaveLength(0);
  });

  it('sem contexto de tenant, o app_user le zero linhas (fail-closed)', async () => {
    const metrics = await appPool.query('SELECT * FROM metric_points');
    expect(metrics.rows).toHaveLength(0);
    const etl = await appPool.query('SELECT * FROM etl_jobs');
    expect(etl.rows).toHaveLength(0);
  });

  // 🔒 Regressao do bypass encontrado na revisao: o Postgres NAO ativa RLS nas
  // tabelas-filhas e o Timescale copia o GRANT da hypertable para cada chunk
  // novo — sem o event trigger da migration 0006, `app_user` lia TODOS os
  // tenants indo direto no chunk. Este teste falha se o trigger sumir.
  it('app_user NAO consegue ler o chunk direto (bypass de RLS fechado)', async () => {
    const chunks = await admin.query<{
      chunk_schema: string;
      chunk_name: string;
    }>(
      `SELECT chunk_schema, chunk_name FROM timescaledb_information.chunks
       WHERE hypertable_name = 'metric_points'`,
    );
    expect(chunks.rows.length).toBeGreaterThan(0);

    for (const chunk of chunks.rows) {
      await expect(
        appPool.query(
          `SELECT * FROM "${chunk.chunk_schema}"."${chunk.chunk_name}"`,
        ),
      ).rejects.toThrow(/permission denied/i);
    }
  });

  // --- WITH CHECK: escrita cross-tenant e REJEITADA ---

  it('WITH CHECK: B nao consegue INSERIR linha carimbada com o tenant do A', async () => {
    await expectRejection(
      tenantDb.withTenant(tenantB, (tx) =>
        tx.insert(metricPoints).values({
          tenantId: tenantA, // <- o ponto do teste
          source: 'fake',
          accountId: 'acc-A',
          metric: 'impressions',
          value: 999_999,
          granularity: 'day',
          ts: WINDOW_START,
          dimensions: {},
          dimensionsHash: 'forjado',
        }),
      ),
      /row-level security/i,
    );
  });

  it('WITH CHECK: B nao consegue INSERIR job carimbado com o tenant do A', async () => {
    await expectRejection(
      tenantDb.withTenant(tenantB, (tx) =>
        tx.insert(etlJobs).values({
          tenantId: tenantA,
          source: 'fake',
          accountId: 'acc-A',
          windowStart: WINDOW_START,
          windowEnd: WINDOW_END,
          granularity: 'day',
        }),
      ),
      /row-level security/i,
    );
  });

  it('o upsert do B sob o proprio tenant nao toca a metrica do A', async () => {
    await sink.upsert(
      tenantB,
      { source: 'fake', accountId: 'acc-A', granularity: 'day' },
      [
        {
          metric: 'impressions',
          value: 999_999,
          ts: WINDOW_START,
          dimensions: { campaign_id: 'camp-do-A' },
        },
      ],
    );

    const aRows = await tenantDb.withTenant(tenantA, (tx) =>
      tx.select().from(metricPoints),
    );
    expect(aRows).toHaveLength(1);
    // Mesma chave logica, tenant diferente => linha propria; a do A fica intacta.
    expect(aRows[0].value).toBe(1000);
  });

  it('a mesma janela de tenants diferentes sao jobs distintos', async () => {
    await jobs.enqueue(tenantB, {
      source: 'fake',
      accountId: 'acc-A',
      windowStart: WINDOW_START,
      windowEnd: WINDOW_END,
      granularity: 'day',
    });

    const aJobs = await jobs.list(tenantA);
    const bJobs = await jobs.list(tenantB);
    expect(aJobs).toHaveLength(1);
    expect(bJobs).toHaveLength(1);
    expect(aJobs[0].id).not.toBe(bJobs[0].id);
  });
});
