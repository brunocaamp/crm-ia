import { createServer, type IncomingMessage, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type Redis from 'ioredis';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApp } from '../src/app.config';
import { AppModule } from '../src/app.module';
import { Role } from '../src/authz/role';
import { DataSourceConnectionsService } from '../src/data-sources/data-source-connections.service';
import { EtlConsumer } from '../src/etl/etl.consumer';
import { EtlRunnerService } from '../src/etl/etl-runner.service';
import { REDIS_CLIENT } from '../src/redis/redis.module';

// e2e do adapter Google Search Console (F2-T6). Prova os criterios de aceite com
// a CADEIA INTEIRA de verdade — cofre da F2-T1 -> adapter -> EtlHttpClient ->
// axios -> sink -> hypertable. O unico pedaco falso e a API do Search Console,
// que roda como servidor HTTP local com um conceito que nenhum e2e anterior
// precisou: uma data ATE ONDE O DADO ESTA FECHADO.
//
// E esse detalhe que permite testar o criterio central do card — "defasagem
// tratada sem buracos" — encenando duas rodadas do scheduler: a primeira deixa
// um dia sem dado, a segunda (com a janela ja avancada) o preenche pelo lookback.
//
// Requer o docker compose (Postgres com TimescaleDB + Redis) + migrations.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

const SITE = 'https://exemplo.com.br/';
const LOOKBACK_DAYS = 5;

// Duas rodadas consecutivas do scheduler, como ele mesmo faria: a janela anda um
// dia. A 1a pede [10/06, 12/06), a 2a pede [11/06, 13/06).
const RUN_1 = { start: '2026-06-10', end: '2026-06-12' };
const RUN_2 = { start: '2026-06-11', end: '2026-06-13' };

// 1 linha de site + 2 de query por dia, x 4 metricas (clicks, impressions, ctr,
// position).
const POINTS_PER_DAY = (1 + 2) * 4;

jest.setTimeout(90000);

interface Tokens {
  accessToken: string;
}

interface RecordedCall {
  path: string;
  method: string | undefined;
  authorization: string | undefined;
  body: {
    startDate?: string;
    endDate?: string;
    dimensions?: string[];
    dataState?: string;
    startRow?: number;
  };
}

function daysBetween(startDate: string, endDate: string): string[] {
  const days: string[] = [];
  const last = Date.parse(`${endDate}T00:00:00.000Z`);
  for (
    let day = Date.parse(`${startDate}T00:00:00.000Z`);
    day <= last;
    day += 24 * 3600 * 1000
  ) {
    days.push(new Date(day).toISOString().slice(0, 10));
  }
  return days;
}

// Servidor falso do Search Console. `settledThrough` e a data ate onde o GSC
// "fechou" o dado — pedir alem disso devolve linha nenhuma, que e exatamente
// como a defasagem se manifesta na vida real.
function startFakeSearchConsole() {
  const calls: RecordedCall[] = [];
  let settledThrough = '2026-06-10';
  let mode: 'ok' | 'throttle-once' = 'ok';
  let throttled = false;

  const server: Server = createServer((req: IncomingMessage, res): void => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as RecordedCall['body']) : {};
      calls.push({
        path: url.pathname,
        method: req.method,
        authorization: req.headers.authorization,
        body,
      });

      if (mode === 'throttle-once' && !throttled) {
        throttled = true;
        // O Google manda 429 SEM `Retry-After`: o tempo de espera vem aninhado
        // no corpo, como google.rpc.RetryInfo.
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 429,
              status: 'RESOURCE_EXHAUSTED',
              message: 'Quota exceeded',
              details: [
                {
                  '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                  retryDelay: '1s',
                },
              ],
            },
          }),
        );
        return;
      }

      const dimensions = body.dimensions ?? ['date'];
      const start = body.startDate ?? '2026-01-01';
      // O provedor nunca devolve alem do que ja fechou.
      const end =
        (body.endDate ?? start) > settledThrough
          ? settledThrough
          : (body.endDate ?? start);

      const rows: unknown[] = [];
      for (const day of daysBetween(start, end)) {
        if (dimensions.length === 1) {
          rows.push({
            keys: [day],
            clicks: 30,
            impressions: 900,
            ctr: 0.0333333,
            position: 6.2,
          });
          continue;
        }
        for (const key of ['agencia de trafego', 'consultoria de midia']) {
          rows.push({
            keys: [day, dimensions[1] === 'page' ? `${SITE}blog` : key],
            clicks: 12,
            impressions: 340,
            ctr: 0.0352941,
            position: 8.4,
          });
        }
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ rows, responseAggregationType: 'byProperty' }));
    });
  });

  server.listen(0, '127.0.0.1');
  return {
    server,
    calls,
    ready: new Promise<string>((resolve) =>
      server.once('listening', () => {
        const { port } = server.address() as AddressInfo;
        resolve(`http://127.0.0.1:${port}/webmasters/v3`);
      }),
    ),
    settleThrough: (date: string) => {
      settledThrough = date;
    },
    setMode: (next: 'ok' | 'throttle-once') => {
      mode = next;
      throttled = false;
    },
  };
}

describe('Google Search Console adapter (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let redis: Redis;
  let runner: EtlRunnerService;
  let connections: DataSourceConnectionsService;
  let gsc: ReturnType<typeof startFakeSearchConsole>;

  let tenantA: string;
  let tenantB: string;
  let managerA: string;
  let managerB: string;

  const savedEnv = { ...process.env };

  async function cleanup(): Promise<void> {
    for (const table of [
      'metric_points',
      'etl_jobs',
      'data_source_credentials',
      'data_source_connections',
      'memberships',
    ]) {
      await admin.query(
        `DELETE FROM ${table} WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'gsc-e2e-%')`,
      );
    }
    await admin.query(`DELETE FROM users WHERE email LIKE 'gsc-e2e-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'gsc-e2e-%'`);
  }

  async function managerToken(tenantId: string): Promise<string> {
    const email = `gsc-e2e-${randomUUID()}@example.com`;
    await request(app.getHttpServer())
      .post('/auth/signup')
      .send({ tenantId, email, password: PASSWORD, name: 'Manager' })
      .expect(201);
    await admin.query(
      `UPDATE memberships SET role_id = (SELECT id FROM roles WHERE slug = $1)
       WHERE tenant_id = $2 AND user_id = (SELECT id FROM users WHERE email = $3)`,
      [Role.MANAGER, tenantId, email],
    );
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ tenantId, email, password: PASSWORD })
      .expect(200);
    return (res.body as Tokens).accessToken;
  }

  async function seedConnection(
    tenantId: string,
    accessToken: string,
  ): Promise<void> {
    await connections.upsertConnection(
      tenantId,
      {
        provider: 'gsc',
        externalAccountId: `gsc-user-${tenantId}`,
        externalAccountName: 'Propriedade',
        scopes: 'https://www.googleapis.com/auth/webmasters.readonly',
        tokenExpiresAt: new Date(Date.now() + 3600 * 1000),
        refreshAt: new Date(Date.now() + 1800 * 1000),
        createdBy: null,
      },
      { accessToken, refreshToken: 'REFRESH-TOKEN' },
    );
  }

  async function ingest(
    token: string,
    tenantId: string,
    window: { start: string; end: string },
    site = SITE,
  ) {
    const res = await request(app.getHttpServer())
      .post('/etl/jobs')
      .set('Authorization', `Bearer ${token}`)
      .send({
        source: 'gsc',
        accountId: site,
        windowStart: `${window.start}T00:00:00.000Z`,
        windowEnd: `${window.end}T00:00:00.000Z`,
        granularity: 'day',
      })
      .expect(201);
    const { jobId } = res.body as { jobId: string };
    return runner.run(tenantId, jobId);
  }

  async function daysWithData(tenantId: string): Promise<string[]> {
    const res = await admin.query<{ dia: string }>(
      `SELECT DISTINCT to_char(ts, 'YYYY-MM-DD') AS dia FROM metric_points
       WHERE tenant_id = $1 ORDER BY 1`,
      [tenantId],
    );
    return res.rows.map((row) => row.dia);
  }

  async function countPoints(tenantId: string): Promise<number> {
    const res = await admin.query<{ count: string }>(
      `SELECT count(*) AS count FROM metric_points WHERE tenant_id = $1`,
      [tenantId],
    );
    return Number(res.rows[0].count);
  }

  async function lastJobError(tenantId: string): Promise<{
    status: string;
    last_error: string | null;
  }> {
    const res = await admin.query<{
      status: string;
      last_error: string | null;
    }>(
      `SELECT status, last_error FROM etl_jobs WHERE tenant_id = $1
       ORDER BY updated_at DESC LIMIT 1`,
      [tenantId],
    );
    return res.rows[0];
  }

  beforeAll(async () => {
    gsc = startFakeSearchConsole();
    process.env.GSC_BASE_URL = await gsc.ready;
    process.env.GSC_DIMENSION_SETS = 'site,query';
    process.env.GSC_LOOKBACK_DAYS = String(LOOKBACK_DAYS);
    process.env.GSC_CACHE_TTL_SECONDS = '21600';
    delete process.env.GSC_DAILY_OPERATIONS_BUDGET;

    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();
    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('GSC E2E A', 'gsc-e2e-a'), ('GSC E2E B', 'gsc-e2e-b')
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
    runner = app.get(EtlRunnerService);
    connections = app.get(DataSourceConnectionsService);
    redis = app.get(REDIS_CLIENT);

    // O contador de operacoes e global e por dia: zerar deixa o teste de
    // orcamento deterministico entre rodadas.
    await redis.del(`etl:ops:gsc:${new Date().toISOString().slice(0, 10)}`);

    managerA = await managerToken(tenantA);
    managerB = await managerToken(tenantB);
    await seedConnection(tenantA, 'TOKEN-DO-TENANT-A');
  });

  afterAll(async () => {
    process.env = { ...savedEnv };
    await cleanup();
    await admin.end();
    await app.close();
    await new Promise<void>((resolve) => gsc.server.close(() => resolve()));
  });

  describe('defasagem tratada sem buracos', () => {
    it('1a rodada: o GSC ainda nao fechou o ultimo dia da janela', async () => {
      // Fechado ate 10/06; a janela do job vai ate 11/06.
      gsc.settleThrough('2026-06-10');

      const outcome = await ingest(managerA, tenantA, RUN_1);

      expect(outcome).toMatchObject({ status: 'succeeded' });
      // O lookback puxou 05/06..10/06; 11/06 (dentro da janela do job) ficou sem
      // dado — este e o BURACO que o card manda tratar.
      expect(await daysWithData(tenantA)).toEqual(
        daysBetween('2026-06-05', '2026-06-10'),
      );
      expect(await countPoints(tenantA)).toBe(6 * POINTS_PER_DAY);
    });

    it('CRITERIO: a 2a rodada PREENCHE o dia que faltou, sem duplicar', async () => {
      // O GSC fechou mais um dia; o scheduler avanca a janela.
      gsc.settleThrough('2026-06-11');

      await ingest(managerA, tenantA, RUN_2);

      // 11/06 apareceu — e nada foi duplicado: os dias que ja existiam foram
      // ATUALIZADOS pelo ON CONFLICT, nao inseridos de novo.
      expect(await daysWithData(tenantA)).toEqual(
        daysBetween('2026-06-05', '2026-06-11'),
      );
      expect(await countPoints(tenantA)).toBe(7 * POINTS_PER_DAY);
    });

    it('CRITERIO: reingestao da mesma janela e idempotente', async () => {
      const before = await countPoints(tenantA);

      await ingest(managerA, tenantA, RUN_1);
      await ingest(managerA, tenantA, RUN_2);

      expect(await countPoints(tenantA)).toBe(before);
    });
  });

  describe('normalizacao', () => {
    it('CRITERIO: os dados de busca chegam normalizados ao Timescale', async () => {
      const res = await admin.query<{
        metric: string;
        value: string;
        dimensions: Record<string, string>;
      }>(
        `SELECT metric, value, dimensions FROM metric_points
         WHERE tenant_id = $1 AND dimensions->>'level' = 'query'
           AND dimensions->>'query' = 'agencia de trafego'
           AND ts = '2026-06-10T00:00:00Z'
         ORDER BY metric`,
        [tenantA],
      );

      expect(res.rows.map((row) => row.metric)).toEqual([
        'clicks',
        'ctr',
        'impressions',
        'position',
      ]);
      expect(Number(res.rows[0].value)).toBe(12);
      // CTR: fracao na origem, PERCENTUAL aqui (mesma escala das outras fontes).
      expect(Number(res.rows[1].value)).toBeCloseTo(3.52941);
      expect(Number(res.rows[3].value)).toBeCloseTo(8.4);
      // O termo buscado e a identidade da linha — por isso e dimensao.
      expect(res.rows[0].dimensions).toEqual({
        level: 'query',
        query: 'agencia de trafego',
      });
    });

    it('site e query sao series distintas', async () => {
      const res = await admin.query<{ level: string; count: string }>(
        `SELECT dimensions->>'level' AS level, count(*) AS count
         FROM metric_points WHERE tenant_id = $1 GROUP BY 1 ORDER BY 1`,
        [tenantA],
      );
      expect(res.rows.map((row) => row.level)).toEqual(['query', 'site']);
      // 7 dias x 4 metricas x (2 queries | 1 site).
      expect(Number(res.rows[0].count)).toBe(7 * 4 * 2);
      expect(Number(res.rows[1].count)).toBe(7 * 4);
    });
  });

  describe('contrato de chamada', () => {
    it('🔒 o token vai no header; corpo e path ficam limpos', () => {
      expect(gsc.calls.length).toBeGreaterThan(0);
      for (const call of gsc.calls) {
        expect(call.method).toBe('POST');
        expect(call.authorization).toBe('Bearer TOKEN-DO-TENANT-A');
        expect(JSON.stringify(call.body)).not.toContain('TOKEN-DO-TENANT-A');
        expect(call.path).toBe(
          `/webmasters/v3/sites/${encodeURIComponent(SITE)}/searchAnalytics/query`,
        );
      }
    });

    it('a janela pedida recua o lookback e o dataState e `final`', () => {
      const primeira = gsc.calls[0];
      expect(primeira.body.startDate).toBe('2026-06-05'); // 10/06 - 5 dias
      expect(primeira.body.endDate).toBe('2026-06-11');
      expect(primeira.body.dataState).toBe('final');
    });

    it('cada dimension set e uma consulta (nunca o produto cartesiano)', () => {
      const dimensoes = gsc.calls.map((call) => call.body.dimensions);
      expect(dimensoes).toContainEqual(['date']);
      expect(dimensoes).toContainEqual(['date', 'query']);
      expect(dimensoes).not.toContainEqual(['date', 'query', 'page']);
    });
  });

  describe('limites', () => {
    it('CRITERIO: 429 com retryDelay no corpo espera e retoma', async () => {
      const tenantC = (
        await admin.query<{ id: string }>(
          `INSERT INTO tenants (name, slug) VALUES ('GSC E2E C', 'gsc-e2e-c') RETURNING id`,
        )
      ).rows[0].id;
      const managerC = await managerToken(tenantC);
      await seedConnection(tenantC, 'TOKEN-DO-TENANT-C');

      gsc.setMode('throttle-once');
      const before = gsc.calls.length;
      const started = Date.now();

      // MESMA propriedade e MESMA janela que o tenant A ja ingeriu (e cacheou):
      // se a chave de cache nao incluisse o tenant, o C nao faria chamada
      // nenhuma — as chamadas contadas abaixo sao o que prova que nao serve.
      const outcome = await ingest(managerC, tenantC, RUN_1);

      gsc.setMode('ok');
      expect(outcome).toMatchObject({ status: 'succeeded' });
      // Esperou de verdade (retryDelay "1s", que so existia no corpo).
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
      // 2 consultas + 1 tentativa perdida no 429.
      expect(gsc.calls.length).toBe(before + 3);
    });
  });

  describe('isolamento por tenant', () => {
    it('🔒 tenant SEM conexao do GSC nao ingere nada', async () => {
      await expect(ingest(managerB, tenantB, RUN_1)).rejects.toThrow();

      expect(await lastJobError(tenantB)).toEqual({
        status: 'failed',
        last_error: 'sem conexao ativa de gsc para este tenant',
      });
      expect(await countPoints(tenantB)).toBe(0);
      expect(await countPoints(tenantA)).toBe(7 * POINTS_PER_DAY);
    });
  });

  describe('validacao no enfileiramento', () => {
    it('propriedade invalida vira 400 na hora', async () => {
      for (const accountId of [
        '../../sites',
        'exemplo.com.br',
        'ftp://exemplo.com/',
        'sc-domain:',
      ]) {
        await request(app.getHttpServer())
          .post('/etl/jobs')
          .set('Authorization', `Bearer ${managerA}`)
          .send({
            source: 'gsc',
            accountId,
            windowStart: `${RUN_1.start}T00:00:00.000Z`,
            windowEnd: `${RUN_1.end}T00:00:00.000Z`,
            granularity: 'day',
          })
          .expect(400);
      }
    });

    it('a propriedade e canonizada no enfileiramento (barra final)', async () => {
      const res = await request(app.getHttpServer())
        .post('/etl/jobs')
        .set('Authorization', `Bearer ${managerA}`)
        .send({
          source: 'gsc',
          // Sem a barra final: tem que cair na MESMA serie.
          accountId: 'https://exemplo.com.br',
          windowStart: `${RUN_1.start}T00:00:00.000Z`,
          windowEnd: `${RUN_1.end}T00:00:00.000Z`,
          granularity: 'day',
        })
        .expect(201);
      const { jobId } = res.body as { jobId: string };
      await runner.run(tenantA, jobId);

      const contas = await admin.query<{ account_id: string }>(
        `SELECT DISTINCT account_id FROM metric_points WHERE tenant_id = $1`,
        [tenantA],
      );
      expect(contas.rows.map((row) => row.account_id)).toEqual([SITE]);
    });
  });

  // Por ultimo DE PROPOSITO: o contador de operacoes e global e por dia.
  describe('orcamento de consultas', () => {
    it('estourado o orcamento, o job para com motivo claro', async () => {
      process.env.GSC_DAILY_OPERATIONS_BUDGET = '1';
      const before = gsc.calls.length;

      // O motivo e conferido no ERRO que o runner relanca, nao na linha do job:
      // o grupo `etl-worker` e compartilhado entre os processos de e2e, entao um
      // worker de outro arquivo pode reexecutar o mesmo job (com outro env) e
      // reescrever `last_error`. A rejeicao aqui e da NOSSA execucao.
      await expect(ingest(managerA, tenantA, RUN_2)).rejects.toThrow(
        'orcamento diario',
      );
      expect(gsc.calls.length).toBe(before);

      delete process.env.GSC_DAILY_OPERATIONS_BUDGET;
    });
  });
});
