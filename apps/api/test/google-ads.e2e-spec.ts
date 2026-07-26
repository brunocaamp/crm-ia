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

// e2e do adapter Google Ads (F2-T4). Prova os criterios de aceite do card com a
// CADEIA INTEIRA de verdade — cofre da F2-T1 -> adapter -> EtlHttpClient (guarda
// de rate-limit + backoff + cache + orcamento de operacoes) -> axios -> sink ->
// hypertable do Timescale. O unico pedaco falso e a API do Google, que roda como
// servidor HTTP local de verdade (nao um mock de modulo).
//
// Diferencas que este arquivo exercita e o do Meta nao podia: POST com GAQL no
// corpo, dinheiro em micros, CTR em fracao e 429 com o tempo de espera DENTRO DO
// CORPO (sem Retry-After).
//
// O EtlConsumer e desligado (mesma razao do etl.e2e-spec: o teste chama o runner
// explicitamente e o worker em paralelo tornaria o assert de status flaky).
// Requer o docker compose (Postgres com TimescaleDB + Redis) + migrations.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

// O Google exibe com hifens e exige so digitos: as duas formas tem que cair na
// mesma serie.
const CUSTOMER_ID = '123-456-7890';
const CUSTOMER_DIGITS = '1234567890';
const DEVELOPER_TOKEN = 'DEV-TOKEN-E2E';
const WINDOW_START = '2026-06-01T00:00:00.000Z';
const WINDOW_END = '2026-06-02T00:00:00.000Z';

const LEVELS = ['account', 'campaign', 'ad_group'];
// 6 escalares + actions{all} + cost_per_action{all} da consulta principal,
// mais actions{lead} da consulta segmentada.
const POINTS_PER_LEVEL = 8 + 1;
const EXPECTED_POINTS = POINTS_PER_LEVEL * LEVELS.length;

jest.setTimeout(90000);

interface Tokens {
  accessToken: string;
}

interface RecordedCall {
  path: string;
  method: string | undefined;
  query: string;
  authorization: string | undefined;
  developerToken: string | string[] | undefined;
  body: { query?: string; pageSize?: number; pageToken?: string };
}

// Linha do relatorio no formato do Google: proto3 JSON (camelCase), int64 como
// STRING, dinheiro em MICROS e CTR em FRACAO.
function metricsRow(level: string): Record<string, unknown> {
  const ids: Record<string, unknown> = {};
  if (level !== 'account') {
    ids.campaign = { id: '17650000001' };
  }
  if (level === 'ad_group') {
    ids.adGroup = { id: '17660000002' };
  }
  return {
    ...ids,
    metrics: {
      costMicros: '349020000',
      impressions: '12034',
      clicks: '233',
      ctr: 0.01936181,
      averageCpc: 1498000,
      averageCpm: 29003000,
      conversions: 12,
      costPerConversion: 29085000,
    },
    segments: { date: '2026-06-01' },
  };
}

function conversionRow(level: string): Record<string, unknown> {
  const ids: Record<string, unknown> = {};
  if (level !== 'account') {
    ids.campaign = { id: '17650000001' };
  }
  if (level === 'ad_group') {
    ids.adGroup = { id: '17660000002' };
  }
  return {
    ...ids,
    metrics: { conversions: 9 },
    segments: { date: '2026-06-01', conversionActionCategory: 'LEAD' },
  };
}

// Servidor falso da Google Ads API. `mode` troca o comportamento no meio do
// teste.
function startFakeGoogleAds() {
  const calls: RecordedCall[] = [];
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
        query: url.search,
        authorization: req.headers.authorization,
        developerToken: req.headers['developer-token'],
        body,
      });

      if (mode === 'throttle-once' && !throttled) {
        throttled = true;
        // 🔒 Repare no que NAO tem aqui: `Retry-After`. O Google poe o tempo de
        // espera aninhado no corpo do erro de quota — e e exatamente isso que o
        // gancho `retryDelayFromBody` da F2-T4 existe para ler.
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 429,
              status: 'RESOURCE_EXHAUSTED',
              details: [
                {
                  errors: [
                    {
                      errorCode: {
                        quotaError: 'RESOURCE_TEMPORARILY_EXHAUSTED',
                      },
                      details: {
                        quotaErrorDetails: {
                          rateScope: 'ACCOUNT',
                          retryDelay: '1s',
                        },
                      },
                    },
                  ],
                },
              ],
            },
          }),
        );
        return;
      }

      const gaql = body.query ?? '';
      const level = gaql.includes('FROM ad_group')
        ? 'ad_group'
        : gaql.includes('FROM campaign')
          ? 'campaign'
          : 'account';
      const row = gaql.includes('segments.conversion_action_category')
        ? conversionRow(level)
        : metricsRow(level);

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ results: [row] }));
    });
  });

  server.listen(0, '127.0.0.1');
  return {
    server,
    calls,
    ready: new Promise<string>((resolve) =>
      server.once('listening', () => {
        const { port } = server.address() as AddressInfo;
        resolve(`http://127.0.0.1:${port}/v21`);
      }),
    ),
    setMode: (next: 'ok' | 'throttle-once') => {
      mode = next;
      throttled = false;
    },
  };
}

describe('Google Ads adapter (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let redis: Redis;
  let runner: EtlRunnerService;
  let connections: DataSourceConnectionsService;
  let google: ReturnType<typeof startFakeGoogleAds>;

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
        `DELETE FROM ${table} WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'gads-e2e-%')`,
      );
    }
    await admin.query(`DELETE FROM users WHERE email LIKE 'gads-e2e-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'gads-e2e-%'`);
  }

  async function managerToken(tenantId: string): Promise<string> {
    const email = `gads-e2e-${randomUUID()}@example.com`;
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
        provider: 'google_ads',
        externalAccountId: `google-user-${tenantId}`,
        externalAccountName: 'Conta Google',
        scopes: 'https://www.googleapis.com/auth/adwords',
        tokenExpiresAt: new Date(Date.now() + 3600 * 1000),
        refreshAt: new Date(Date.now() + 1800 * 1000),
        createdBy: null,
      },
      { accessToken, refreshToken: 'REFRESH-TOKEN' },
    );
  }

  // Enfileira por HTTP e roda o job pelo runner (o mesmo caminho do worker).
  async function ingest(token: string, tenantId: string, accountId: string) {
    const res = await request(app.getHttpServer())
      .post('/etl/jobs')
      .set('Authorization', `Bearer ${token}`)
      .send({
        source: 'google_ads',
        accountId,
        windowStart: WINDOW_START,
        windowEnd: WINDOW_END,
        granularity: 'day',
      })
      .expect(201);
    const { jobId } = res.body as { jobId: string };
    return runner.run(tenantId, jobId);
  }

  async function countPoints(tenantId: string): Promise<number> {
    const res = await admin.query<{ count: string }>(
      `SELECT count(*) AS count FROM metric_points WHERE tenant_id = $1`,
      [tenantId],
    );
    return Number(res.rows[0].count);
  }

  // O runner RELANCA a falha (para o bus redelivrar) depois de gravar o motivo
  // sanitizado no job. Quem quer conferir o motivo le a linha, nao o retorno.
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
    google = startFakeGoogleAds();
    // O adapter le a base por env: e assim que a cadeia real aponta para o
    // servidor falso sem nenhum mock de modulo.
    process.env.GOOGLE_ADS_BASE_URL = await google.ready;
    process.env.GOOGLE_ADS_DEVELOPER_TOKEN = DEVELOPER_TOKEN;
    process.env.GOOGLE_ADS_LEVELS = LEVELS.join(',');
    process.env.GOOGLE_ADS_CONVERSION_BREAKDOWN = 'true';
    delete process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID;
    delete process.env.GOOGLE_ADS_DAILY_OPERATIONS_BUDGET;
    // Cache curto mas ativo: o teste de "cache reduz chamadas" depende dele.
    process.env.ETL_CACHE_TTL_SECONDS = '300';

    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();
    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('Google E2E A', 'gads-e2e-a'), ('Google E2E B', 'gads-e2e-b')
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

    // O contador de operacoes e GLOBAL e por dia (nao ha tenant nele): zerar
    // aqui deixa o teste de orcamento deterministico entre rodadas.
    await redis.del(
      `etl:ops:google_ads:${new Date().toISOString().slice(0, 10)}`,
    );

    managerA = await managerToken(tenantA);
    managerB = await managerToken(tenantB);

    // Conexao Google ATIVA so para o tenant A — o token entra no cofre cifrado,
    // exatamente como o callback OAuth da F2-T1 faria.
    await seedConnection(tenantA, 'TOKEN-DO-TENANT-A');
  });

  afterAll(async () => {
    process.env = { ...savedEnv };
    await cleanup();
    await admin.end();
    await app.close();
    await new Promise<void>((resolve) => google.server.close(() => resolve()));
  });

  describe('ingestao ponta a ponta', () => {
    it('CRITERIO: as metricas chegam ao Timescale ja normalizadas', async () => {
      const outcome = await ingest(managerA, tenantA, CUSTOMER_ID);

      expect(outcome).toEqual({
        status: 'succeeded',
        pointsIngested: EXPECTED_POINTS,
      });

      const rows = await admin.query<{
        metric: string;
        value: string;
        dimensions: Record<string, string>;
        ts: Date;
        account_id: string;
      }>(
        `SELECT metric, value, dimensions, ts, account_id FROM metric_points
         WHERE tenant_id = $1 AND dimensions->>'level' = 'ad_group'
           AND metric IN ('spend', 'ctr', 'cpc')
         ORDER BY metric`,
        [tenantA],
      );
      const byMetric = new Map(
        rows.rows.map((row) => [row.metric, Number(row.value)]),
      );

      // MICROS viraram moeda da conta...
      expect(byMetric.get('spend')).toBeCloseTo(349.02);
      expect(byMetric.get('cpc')).toBeCloseTo(1.498);
      // ...e o CTR, que o Google manda em fracao, esta na MESMA escala do Meta.
      expect(byMetric.get('ctr')).toBeCloseTo(1.936181);

      const point = rows.rows[0];
      // So IDs viram dimensao — nenhum nome de campanha.
      expect(point.dimensions).toEqual({
        level: 'ad_group',
        campaign_id: '17650000001',
        ad_group_id: '17660000002',
      });
      expect(point.ts.toISOString()).toBe('2026-06-01T00:00:00.000Z');
      // O accountId foi canonizado no enfileiramento ("123-456-7890").
      expect(point.account_id).toBe(CUSTOMER_DIGITS);
    });

    it('conversoes: o agregado do Google sai como `all`, o detalhe por categoria', async () => {
      const res = await admin.query<{
        metric: string;
        value: string;
        action_type: string;
      }>(
        `SELECT metric, value, dimensions->>'action_type' AS action_type
         FROM metric_points
         WHERE tenant_id = $1 AND dimensions->>'level' = 'campaign'
           AND metric IN ('actions', 'cost_per_action')
         ORDER BY metric, dimensions->>'action_type'`,
        [tenantA],
      );

      expect(res.rows.map((r) => `${r.metric}:${r.action_type}`)).toEqual([
        'actions:all',
        'actions:lead',
        'cost_per_action:all',
      ]);
      // O agregado e o numero do proprio Google; o detalhe vem da categoria da
      // acao de conversao.
      expect(Number(res.rows[0].value)).toBe(12);
      expect(Number(res.rows[1].value)).toBe(9);
      // CPA em micros na origem, moeda da conta aqui.
      expect(Number(res.rows[2].value)).toBeCloseTo(29.085);
      // ⚠️ `all` CONTEM `lead`: somar `actions` entre action_types e contagem
      // dupla — mesma regra da F2-T3.
    });

    it('os 3 niveis viram series distintas (conta/campanha/grupo)', async () => {
      const res = await admin.query<{ level: string; count: string }>(
        `SELECT dimensions->>'level' AS level, count(*) AS count
         FROM metric_points WHERE tenant_id = $1 GROUP BY 1 ORDER BY 1`,
        [tenantA],
      );
      expect(res.rows.map((r) => r.level).sort()).toEqual([...LEVELS].sort());
      for (const row of res.rows) {
        expect(Number(row.count)).toBe(POINTS_PER_LEVEL);
      }
    });

    it('CRITERIO: o cache reduz chamadas repetidas', async () => {
      const before = google.calls.length;

      await ingest(managerA, tenantA, CUSTOMER_ID);

      // Mesma janela, mesma GAQL => cache-hit em todas as consultas: ZERO
      // chamadas ao provedor (que e o recurso escasso e com cota).
      expect(google.calls.length).toBe(before);
    });

    it('CRITERIO: reprocessar a mesma janela nao duplica', async () => {
      const before = await countPoints(tenantA);

      await ingest(managerA, tenantA, CUSTOMER_ID);
      // A segunda usa a outra forma do id: canonizada no enfileiramento, cai na
      // MESMA serie em vez de duplicar tudo.
      await ingest(managerA, tenantA, CUSTOMER_DIGITS);

      expect(await countPoints(tenantA)).toBe(before);
      expect(before).toBe(EXPECTED_POINTS);
    });
  });

  describe('contrato de chamada', () => {
    it('🔒 os dois segredos vao em header; corpo e query string ficam limpos', () => {
      expect(google.calls.length).toBeGreaterThan(0);
      for (const call of google.calls) {
        expect(call.method).toBe('POST');
        expect(call.authorization).toBe('Bearer TOKEN-DO-TENANT-A');
        expect(call.developerToken).toBe(DEVELOPER_TOKEN);
        expect(call.query).toBe('');
        const serialized = JSON.stringify(call.body);
        expect(serialized).not.toContain('TOKEN-DO-TENANT-A');
        expect(serialized).not.toContain(DEVELOPER_TOKEN);
      }
    });

    it('POST em /customers/<id>/googleAds:search com GAQL diaria', () => {
      const call = google.calls[0];
      expect(call.path).toBe(
        `/v21/customers/${CUSTOMER_DIGITS}/googleAds:search`,
      );
      expect(call.body.query).toContain('segments.date');
      expect(call.body.query).toContain(
        "BETWEEN '2026-06-01' AND '2026-06-01'",
      );
      // Nome nao vira dimensao, entao nem se pede.
      expect(call.body.query).not.toContain('.name');
    });
  });

  describe('rate-limit', () => {
    it('CRITERIO: 429 com o delay no CORPO faz esperar e retomar', async () => {
      // Tenant proprio: a pausa gravada no Redis e por (fonte, tenant) e nao
      // pode contaminar os outros testes deste arquivo.
      const tenantC = (
        await admin.query<{ id: string }>(
          `INSERT INTO tenants (name, slug) VALUES ('Google E2E C', 'gads-e2e-c') RETURNING id`,
        )
      ).rows[0].id;
      const managerC = await managerToken(tenantC);
      await seedConnection(tenantC, 'TOKEN-DO-TENANT-C');

      google.setMode('throttle-once');
      const before = google.calls.length;
      const started = Date.now();

      // MESMA conta que o tenant A ja ingeriu (e cacheou): se a chave de cache
      // nao incluisse o tenant, o C serviria a resposta do A e nao faria
      // chamada nenhuma — a contagem abaixo e o que prova que nao serve.
      const outcome = await ingest(managerC, tenantC, CUSTOMER_ID);

      google.setMode('ok');
      expect(outcome).toEqual({
        status: 'succeeded',
        pointsIngested: EXPECTED_POINTS,
      });
      // Esperou de verdade (retryDelay "1s", que so existia no corpo).
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
      // 3 niveis x 2 consultas + 1 tentativa perdida no 429.
      expect(google.calls.length).toBe(before + LEVELS.length * 2 + 1);
      expect(await countPoints(tenantC)).toBe(EXPECTED_POINTS);
    });
  });

  describe('isolamento por tenant', () => {
    it('🔒 tenant SEM conexao Google nao ingere nada (e nao ve os dados de A)', async () => {
      // O cofre e consultado com o tenant do JOB: o tenant B nao alcanca a
      // conexao do A nem por engano — para ele, simplesmente nao existe token.
      await expect(ingest(managerB, tenantB, CUSTOMER_ID)).rejects.toThrow();

      expect(await lastJobError(tenantB)).toEqual({
        status: 'failed',
        last_error: 'sem conexao ativa de google_ads para este tenant',
      });
      expect(await countPoints(tenantB)).toBe(0);

      const visivel = await request(app.getHttpServer())
        .get('/etl/metrics')
        .query({ source: 'google_ads' })
        .set('Authorization', `Bearer ${managerB}`)
        .expect(200);
      expect(visivel.body).toEqual([]);
      // ...e o A segue intacto.
      expect(await countPoints(tenantA)).toBe(EXPECTED_POINTS);
    });
  });

  describe('validacao no enfileiramento', () => {
    it('customer id invalido vira 400 na hora (nao um job failed depois)', async () => {
      for (const accountId of ['../../customers/999', '12345', 'act_123']) {
        await request(app.getHttpServer())
          .post('/etl/jobs')
          .set('Authorization', `Bearer ${managerA}`)
          .send({
            source: 'google_ads',
            accountId,
            windowStart: WINDOW_START,
            windowEnd: WINDOW_END,
            granularity: 'day',
          })
          .expect(400);
      }
    });

    it('granularidade hour falha com motivo claro (o relatorio e diario)', async () => {
      const res = await request(app.getHttpServer())
        .post('/etl/jobs')
        .set('Authorization', `Bearer ${managerA}`)
        .send({
          source: 'google_ads',
          accountId: CUSTOMER_ID,
          windowStart: WINDOW_START,
          windowEnd: WINDOW_END,
          granularity: 'hour',
        })
        .expect(201);
      const { jobId } = res.body as { jobId: string };

      await expect(runner.run(tenantA, jobId)).rejects.toThrow();

      const job = await lastJobError(tenantA);
      expect(job.status).toBe('failed');
      expect(job.last_error).toContain('granularidade "day"');
    });
  });

  // Por ultimo DE PROPOSITO: o contador de operacoes e global e por dia, entao
  // gasta-lo cedo atrapalharia os testes acima.
  describe('quota de operacoes/dia', () => {
    it('CRITERIO: estourado o orcamento, o job para com motivo claro', async () => {
      process.env.GOOGLE_ADS_DAILY_OPERATIONS_BUDGET = '1';
      const before = google.calls.length;

      await expect(
        ingest(managerA, tenantA, `${CUSTOMER_DIGITS}`),
      ).rejects.toThrow();

      const job = await lastJobError(tenantA);
      expect(job.status).toBe('failed');
      expect(job.last_error).toContain('orcamento diario');
      // Nao adiantou nem tentar: a cota e por developer token, entao insistir
      // so queimaria o dia inteiro.
      expect(google.calls.length).toBe(before);

      delete process.env.GOOGLE_ADS_DAILY_OPERATIONS_BUDGET;
    });
  });
});
