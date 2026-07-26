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
import { EtlRunnerService } from '../src/etl/etl-runner.service';

// e2e do framework de ETL (F2-T2). Prova os criterios de aceite do card:
//  1. um adapter de exemplo (fake) ingere dados para o Timescale;
//  2. reprocessar a mesma janela NAO duplica;
//  3. a tabela de metricas e uma hypertable de verdade (particionada em chunks);
//  4. isolamento por tenant no caminho HTTP.
//
// O runner e chamado direto e o EtlConsumer e DESLIGADO no modulo de teste: com
// ele de pe, o worker processaria o mesmo job pelo bus em paralelo e o assert de
// `status: succeeded` poderia observar `running`. O caminho consumer->runner tem
// cobertura propria no spec unitario.
//
// Desligar o consumer DESTE app nao basta: os outros arquivos e2e sobem o
// AppModule inteiro, e o consumer deles compartilha o grupo `etl-worker` no
// mesmo Redis — um job publicado aqui pode ser executado por outro processo de
// teste. Por isso o assert de status usa `waitForJob` (estado terminal), nao uma
// leitura instantanea. A execucao dupla e inofensiva: a ingestao e idempotente.
// Requer o docker compose (Postgres com TimescaleDB + Redis) + migrations.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

// Janela de 1 dia + granularidade dia => 1 instante x 2 campanhas x 3 metricas.
const WINDOW_START = '2026-05-01T00:00:00.000Z';
const WINDOW_END = '2026-05-02T00:00:00.000Z';
const EXPECTED_POINTS = 6;

jest.setTimeout(60000);

interface Tokens {
  accessToken: string;
}

describe('ETL (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let runner: EtlRunnerService;
  let tenantA: string;
  let tenantB: string;
  const aTokens = new Map<Role, string>();
  let bUserToken: string;

  async function cleanup(): Promise<void> {
    await admin.query(
      `DELETE FROM metric_points WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'etl-e2e-%')`,
    );
    await admin.query(
      `DELETE FROM etl_jobs WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'etl-e2e-%')`,
    );
    await admin.query(
      `DELETE FROM memberships WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'etl-e2e-%')`,
    );
    await admin.query(`DELETE FROM users WHERE email LIKE 'etl-e2e-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'etl-e2e-%'`);
  }

  async function tokenForRole(tenantId: string, role: Role): Promise<string> {
    const email = `etl-e2e-${role}-${randomUUID()}@example.com`;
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

  const auth = (t: string) => `Bearer ${t}`;

  // Enfileira a janela via HTTP e executa o job pelo runner (o mesmo caminho do
  // worker), devolvendo quantos pontos entraram.
  async function ingest(accountId: string): Promise<number> {
    const res = await request(app.getHttpServer())
      .post('/etl/jobs')
      .set('Authorization', auth(aTokens.get(Role.MANAGER)!))
      .send({
        source: 'fake',
        accountId,
        windowStart: WINDOW_START,
        windowEnd: WINDOW_END,
        granularity: 'day',
      })
      .expect(201);
    const { jobId } = res.body as { jobId: string };

    const outcome = await runner.run(tenantA, jobId);
    expect(outcome.status).toBe('succeeded');
    return outcome.status === 'succeeded' ? outcome.pointsIngested : 0;
  }

  // O job pode ser executado DUAS vezes: uma pelo runner que este teste chama e
  // outra por um EtlConsumer vivo de OUTRO arquivo e2e rodando em paralelo (o
  // grupo `etl-worker` e compartilhado no Redis — e exatamente o que um consumer
  // group faz). A corrida e inofensiva porque a ingestao e idempotente, mas o
  // status oscila `running` -> `succeeded`. Entao o assert espera o estado
  // TERMINAL em vez de fotografar um instante.
  async function waitForJob(
    accountId: string,
    timeoutMs = 10000,
  ): Promise<{ source: string; status: string; pointsIngested: number }> {
    const deadline = Date.now() + timeoutMs;
    let last:
      { source: string; status: string; pointsIngested: number } | undefined;
    while (Date.now() < deadline) {
      const res = await request(app.getHttpServer())
        .get('/etl/jobs')
        .set('Authorization', auth(aTokens.get(Role.USER)!))
        .expect(200);
      last = (
        res.body as Array<{
          source: string;
          status: string;
          pointsIngested: number;
          accountId: string;
        }>
      ).find((j) => j.accountId === accountId);
      if (last && (last.status === 'succeeded' || last.status === 'failed')) {
        return last;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(
      `job de ${accountId} nao chegou a estado terminal: ${JSON.stringify(last)}`,
    );
  }

  async function countPoints(tenantId: string): Promise<number> {
    const res = await admin.query<{ count: string }>(
      `SELECT count(*) AS count FROM metric_points WHERE tenant_id = $1`,
      [tenantId],
    );
    return Number(res.rows[0].count);
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();
    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('ETL E2E A', 'etl-e2e-a'), ('ETL E2E B', 'etl-e2e-b')
       RETURNING id`,
    );
    [tenantA, tenantB] = [seeded.rows[0].id, seeded.rows[1].id];

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      // Consumer no-op: o teste dispara o runner explicitamente (ver nota acima).
      .overrideProvider(EtlConsumer)
      .useValue({
        onModuleInit: () => undefined,
        onModuleDestroy: () => undefined,
      })
      .compile();
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
    runner = app.get(EtlRunnerService);

    for (const role of [Role.USER, Role.MANAGER]) {
      aTokens.set(role, await tokenForRole(tenantA, role));
    }
    bUserToken = await tokenForRole(tenantB, Role.USER);
  });

  afterAll(async () => {
    await cleanup();
    await admin.end();
    await app.close();
  });

  describe('RBAC e validacao', () => {
    it('enfileirar job e negado para user (403)', async () => {
      await request(app.getHttpServer())
        .post('/etl/jobs')
        .set('Authorization', auth(aTokens.get(Role.USER)!))
        .send({
          source: 'fake',
          accountId: 'acc-1',
          windowStart: WINDOW_START,
          windowEnd: WINDOW_END,
          granularity: 'day',
        })
        .expect(403);
    });

    it('fonte fora do registry => 400', async () => {
      await request(app.getHttpServer())
        .post('/etl/jobs')
        .set('Authorization', auth(aTokens.get(Role.MANAGER)!))
        .send({
          source: 'fonte-que-nao-existe',
          accountId: 'acc-1',
          windowStart: WINDOW_START,
          windowEnd: WINDOW_END,
          granularity: 'day',
        })
        .expect(400);
    });

    it('janela invertida => 400', async () => {
      await request(app.getHttpServer())
        .post('/etl/jobs')
        .set('Authorization', auth(aTokens.get(Role.MANAGER)!))
        .send({
          source: 'fake',
          accountId: 'acc-1',
          windowStart: WINDOW_END,
          windowEnd: WINDOW_START,
          granularity: 'day',
        })
        .expect(400);
    });

    it('GET /etl/sources lista o adapter de exemplo', async () => {
      const res = await request(app.getHttpServer())
        .get('/etl/sources')
        .set('Authorization', auth(aTokens.get(Role.USER)!))
        .expect(200);
      expect(res.body).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 'fake' })]),
      );
    });
  });

  describe('ingestao + idempotencia', () => {
    it('CRITERIO: o adapter de exemplo ingere dados para o Timescale', async () => {
      const ingested = await ingest('acc-ingest');

      expect(ingested).toBe(EXPECTED_POINTS);
      expect(await countPoints(tenantA)).toBe(EXPECTED_POINTS);

      const res = await request(app.getHttpServer())
        .get('/etl/metrics')
        .query({ source: 'fake', metric: 'impressions' })
        .set('Authorization', auth(aTokens.get(Role.USER)!))
        .expect(200);
      const rows = res.body as Array<{ metric: string; dimensions: unknown }>;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows[0].metric).toBe('impressions');
      expect(rows[0].dimensions).toMatchObject({ account: 'acc-ingest' });
    });

    it('CRITERIO: reprocessar a MESMA janela nao duplica', async () => {
      const before = await countPoints(tenantA);

      // Mesma fonte, mesma conta, mesma janela — o caminho de reprocessamento.
      await ingest('acc-ingest');
      await ingest('acc-ingest');

      expect(await countPoints(tenantA)).toBe(before);
    });

    it('o job guarda o resultado (succeeded + pontos ingeridos)', async () => {
      expect(await waitForJob('acc-ingest')).toMatchObject({
        source: 'fake',
        status: 'succeeded',
        pointsIngested: EXPECTED_POINTS,
      });
    });

    it('reenfileirar a mesma janela REUSA o job (nao cria irmao)', async () => {
      const res = await request(app.getHttpServer())
        .get('/etl/jobs')
        .set('Authorization', auth(aTokens.get(Role.USER)!))
        .expect(200);
      const forAccount = (res.body as Array<{ accountId: string }>).filter(
        (j) => j.accountId === 'acc-ingest',
      );
      expect(forAccount).toHaveLength(1);
    });

    it('conta diferente gera pontos proprios (nao colide com a anterior)', async () => {
      const before = await countPoints(tenantA);

      await ingest('acc-outra');

      expect(await countPoints(tenantA)).toBe(before + EXPECTED_POINTS);
    });
  });

  describe('particionamento (TimescaleDB)', () => {
    it('metric_points e uma hypertable', async () => {
      const res = await admin.query(
        `SELECT hypertable_name FROM timescaledb_information.hypertables
         WHERE hypertable_name = 'metric_points'`,
      );
      expect(res.rows).toHaveLength(1);
    });

    it('a ingestao criou chunks (particionamento por tempo funcionando)', async () => {
      const res = await admin.query<{ count: string }>(
        `SELECT count(*) AS count FROM timescaledb_information.chunks
         WHERE hypertable_name = 'metric_points'`,
      );
      expect(Number(res.rows[0].count)).toBeGreaterThan(0);
    });

    it('o indice de idempotencia existe e inclui a coluna de particao', async () => {
      const res = await admin.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes
         WHERE tablename = 'metric_points' AND indexname = 'metric_points_idem_uq'`,
      );
      expect(res.rows).toHaveLength(1);
      expect(res.rows[0].indexdef).toContain('UNIQUE');
      expect(res.rows[0].indexdef).toContain('ts');
    });
  });

  describe('isolamento por tenant (HTTP)', () => {
    it('tenant B nao ve as metricas do tenant A', async () => {
      const res = await request(app.getHttpServer())
        .get('/etl/metrics')
        .query({ source: 'fake' })
        .set('Authorization', auth(bUserToken))
        .expect(200);
      expect(res.body).toEqual([]);
    });

    it('tenant B nao ve os jobs do tenant A', async () => {
      const res = await request(app.getHttpServer())
        .get('/etl/jobs')
        .set('Authorization', auth(bUserToken))
        .expect(200);
      expect(res.body).toEqual([]);
    });
  });
});
