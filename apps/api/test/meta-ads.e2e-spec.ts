import { createServer, type IncomingMessage, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Pool } from 'pg';
import request from 'supertest';
import type { App } from 'supertest/types';
import { configureApp } from '../src/app.config';
import { AppModule } from '../src/app.module';
import { Role } from '../src/authz/role';
import { DataSourceConnectionsService } from '../src/data-sources/data-source-connections.service';
import { EtlConsumer } from '../src/etl/etl.consumer';
import { EtlRunnerService } from '../src/etl/etl-runner.service';

// e2e do adapter Meta Ads (F2-T3). Prova os criterios de aceite do card com a
// CADEIA INTEIRA de verdade — cofre da F2-T1 -> adapter -> EtlHttpClient (guarda
// de rate-limit + backoff + cache) -> axios -> sink -> hypertable do Timescale.
// O unico pedaco falso e o Graph API, que roda como servidor HTTP local de
// verdade (nao um mock de modulo): e o que permite exercitar 429, header de BUC,
// paginacao por cursor e a asserção de que o token NUNCA vai na query string.
//
// O EtlConsumer e desligado (mesma razao do etl.e2e-spec: o teste chama o runner
// explicitamente e o worker em paralelo tornaria o assert de status flaky).
// Requer o docker compose (Postgres com TimescaleDB + Redis) + migrations.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

const AD_ACCOUNT = '100200300400500';
const WINDOW_START = '2026-06-01T00:00:00.000Z';
const WINDOW_END = '2026-06-02T00:00:00.000Z';

// 6 escalares (spend/impressions/clicks/ctr/cpc/cpm) + actions{lead} +
// cost_per_action{lead} = 8 pontos por linha; 1 linha por nivel, 4 niveis.
const POINTS_PER_ROW = 8;
const LEVELS = ['account', 'campaign', 'adset', 'ad'];
const EXPECTED_POINTS = POINTS_PER_ROW * LEVELS.length;

jest.setTimeout(90000);

interface Tokens {
  accessToken: string;
}

interface RecordedCall {
  path: string;
  query: URLSearchParams;
  authorization: string | undefined;
}

// Servidor Graph falso. `mode` troca o comportamento no meio do teste.
function startFakeGraph() {
  const calls: RecordedCall[] = [];
  let mode: 'ok' | 'throttle-once' = 'ok';
  let throttled = false;

  const server: Server = createServer((req: IncomingMessage, res): void => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    calls.push({
      path: url.pathname,
      query: url.searchParams,
      authorization: req.headers.authorization,
    });

    if (mode === 'throttle-once' && !throttled) {
      throttled = true;
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '1',
      });
      res.end(JSON.stringify({ error: { code: 17, message: 'slow down' } }));
      return;
    }

    const level = url.searchParams.get('level') ?? 'account';
    res.writeHead(200, {
      'content-type': 'application/json',
      // Uso baixo: nao dispara a guarda proativa (que tem teste proprio).
      'x-business-use-case-usage': JSON.stringify({
        '1234567890': [{ type: 'ads_insights', call_count: 5 }],
      }),
    });
    res.end(JSON.stringify({ data: [rowFor(level)] }));
  });

  server.listen(0, '127.0.0.1');
  return {
    server,
    calls,
    ready: new Promise<string>((resolve) =>
      server.once('listening', () => {
        const { port } = server.address() as AddressInfo;
        resolve(`http://127.0.0.1:${port}/v21.0`);
      }),
    ),
    setMode: (next: 'ok' | 'throttle-once') => {
      mode = next;
      throttled = false;
    },
  };
}

// Linha do Insights no formato do Meta: numeros como STRING, acoes em lista.
function rowFor(level: string): Record<string, unknown> {
  const ids: Record<string, string> = {};
  if (level !== 'account') {
    ids.campaign_id = '23851111111111111';
  }
  if (level === 'adset' || level === 'ad') {
    ids.adset_id = '23852222222222222';
  }
  if (level === 'ad') {
    ids.ad_id = '23853333333333333';
  }
  return {
    date_start: '2026-06-01',
    date_stop: '2026-06-01',
    ...ids,
    spend: '349.02',
    impressions: '12034',
    clicks: '233',
    ctr: '1.936181',
    cpc: '1.498',
    cpm: '29.003',
    actions: [
      { action_type: 'link_click', value: '180' },
      { action_type: 'lead', value: '12' },
    ],
    cost_per_action_type: [{ action_type: 'lead', value: '29.085' }],
  };
}

describe('Meta Ads adapter (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let runner: EtlRunnerService;
  let connections: DataSourceConnectionsService;
  let graph: ReturnType<typeof startFakeGraph>;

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
        `DELETE FROM ${table} WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'meta-e2e-%')`,
      );
    }
    await admin.query(`DELETE FROM users WHERE email LIKE 'meta-e2e-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'meta-e2e-%'`);
  }

  async function managerToken(tenantId: string): Promise<string> {
    const email = `meta-e2e-${randomUUID()}@example.com`;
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

  // Enfileira por HTTP e roda o job pelo runner (o mesmo caminho do worker).
  async function ingest(token: string, tenantId: string, accountId: string) {
    const res = await request(app.getHttpServer())
      .post('/etl/jobs')
      .set('Authorization', `Bearer ${token}`)
      .send({
        source: 'meta_ads',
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
    graph = startFakeGraph();
    // O adapter le a base do Graph por env: e assim que a cadeia real aponta
    // para o servidor falso sem nenhum mock de modulo.
    process.env.META_GRAPH_BASE_URL = await graph.ready;
    process.env.META_ADS_LEVELS = LEVELS.join(',');
    // Cache curto mas ativo: o teste de "cache reduz chamadas" depende dele.
    process.env.ETL_CACHE_TTL_SECONDS = '300';

    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();
    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('Meta E2E A', 'meta-e2e-a'), ('Meta E2E B', 'meta-e2e-b')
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

    managerA = await managerToken(tenantA);
    managerB = await managerToken(tenantB);

    // Conexao Meta ATIVA so para o tenant A — o token entra no cofre cifrado,
    // exatamente como o callback OAuth da F2-T1 faria.
    await connections.upsertConnection(
      tenantA,
      {
        provider: 'meta_ads',
        externalAccountId: 'fb-user-A',
        externalAccountName: 'Conta A',
        scopes: 'ads_read,read_insights',
        tokenExpiresAt: new Date(Date.now() + 60 * 24 * 3600 * 1000),
        refreshAt: new Date(Date.now() + 50 * 24 * 3600 * 1000),
        createdBy: null,
      },
      { accessToken: 'TOKEN-DO-TENANT-A', refreshToken: null },
    );
  });

  afterAll(async () => {
    process.env = { ...savedEnv };
    await cleanup();
    await admin.end();
    await app.close();
    await new Promise<void>((resolve) => graph.server.close(() => resolve()));
  });

  describe('ingestao ponta a ponta', () => {
    it('CRITERIO: os dados chegam ao Timescale no schema normalizado', async () => {
      const outcome = await ingest(managerA, tenantA, AD_ACCOUNT);

      expect(outcome).toEqual({
        status: 'succeeded',
        pointsIngested: EXPECTED_POINTS,
      });
      expect(await countPoints(tenantA)).toBe(EXPECTED_POINTS);

      const rows = await admin.query<{
        metric: string;
        value: string;
        dimensions: Record<string, string>;
        ts: Date;
        account_id: string;
      }>(
        `SELECT metric, value, dimensions, ts, account_id FROM metric_points
         WHERE tenant_id = $1 AND metric = 'spend' AND dimensions->>'level' = 'ad'`,
        [tenantA],
      );
      expect(rows.rows).toHaveLength(1);
      const point = rows.rows[0];
      expect(Number(point.value)).toBeCloseTo(349.02);
      // So IDs viram dimensao — nenhum nome de campanha.
      expect(point.dimensions).toEqual({
        level: 'ad',
        campaign_id: '23851111111111111',
        adset_id: '23852222222222222',
        ad_id: '23853333333333333',
      });
      expect(point.ts.toISOString()).toBe('2026-06-01T00:00:00.000Z');
      // O accountId foi canonizado no enfileiramento ("123" -> "act_123").
      expect(point.account_id).toBe(`act_${AD_ACCOUNT}`);
    });

    it('conversoes e CPL saem por action_type (sem agregado inventado)', async () => {
      const res = await admin.query<{ metric: string; value: string }>(
        `SELECT metric, value FROM metric_points
         WHERE tenant_id = $1 AND dimensions->>'level' = 'campaign'
           AND dimensions->>'action_type' = 'lead'
         ORDER BY metric`,
        [tenantA],
      );

      expect(res.rows.map((r) => r.metric)).toEqual([
        'actions',
        'cost_per_action',
      ]);
      expect(Number(res.rows[0].value)).toBe(12);
      expect(Number(res.rows[1].value)).toBeCloseTo(29.085);

      // `link_click` esta fora da allowlist: nao virou ponto.
      const fora = await admin.query(
        `SELECT 1 FROM metric_points
         WHERE tenant_id = $1 AND dimensions->>'action_type' = 'link_click'`,
        [tenantA],
      );
      expect(fora.rows).toHaveLength(0);
    });

    it('os 4 niveis viram series distintas (conta/campanha/adset/ad)', async () => {
      const res = await admin.query<{ level: string; count: string }>(
        `SELECT dimensions->>'level' AS level, count(*) AS count
         FROM metric_points WHERE tenant_id = $1 GROUP BY 1 ORDER BY 1`,
        [tenantA],
      );
      expect(res.rows.map((r) => r.level).sort()).toEqual([...LEVELS].sort());
      for (const row of res.rows) {
        expect(Number(row.count)).toBe(POINTS_PER_ROW);
      }
    });

    it('CRITERIO: o cache reduz chamadas repetidas', async () => {
      const before = graph.calls.length;

      await ingest(managerA, tenantA, AD_ACCOUNT);

      // Mesma janela, mesmos params => cache-hit em todos os niveis: ZERO
      // chamadas ao provedor (que e o recurso escasso e rate-limitado).
      expect(graph.calls.length).toBe(before);
    });

    it('CRITERIO: reprocessar a mesma janela nao duplica', async () => {
      const before = await countPoints(tenantA);

      await ingest(managerA, tenantA, AD_ACCOUNT);
      await ingest(managerA, tenantA, `act_${AD_ACCOUNT}`);

      // A segunda usa a outra forma do id: canonizada no enfileiramento, cai na
      // MESMA serie em vez de duplicar tudo.
      expect(await countPoints(tenantA)).toBe(before);
      expect(before).toBe(EXPECTED_POINTS);
    });
  });

  describe('contrato de chamada ao Graph', () => {
    it('🔒 o token vai no header e NUNCA na query string', () => {
      expect(graph.calls.length).toBeGreaterThan(0);
      for (const call of graph.calls) {
        expect(call.authorization).toBe('Bearer TOKEN-DO-TENANT-A');
        expect(call.query.get('access_token')).toBeNull();
        expect(call.query.toString()).not.toContain('TOKEN-DO-TENANT-A');
      }
    });

    it('chama /act_<id>/insights com field selection e janela diaria', () => {
      const call = graph.calls[0];
      expect(call.path).toBe(`/v21.0/act_${AD_ACCOUNT}/insights`);
      expect(call.query.get('time_increment')).toBe('1');
      expect(call.query.get('time_range')).toBe(
        JSON.stringify({ since: '2026-06-01', until: '2026-06-01' }),
      );
      const fields = call.query.get('fields') ?? '';
      expect(fields).toContain('spend');
      expect(fields).toContain('cost_per_action_type');
      expect(fields).not.toContain('_name');
    });
  });

  describe('rate-limit', () => {
    it('CRITERIO: ao tomar 429 o framework espera e retoma', async () => {
      // Tenant proprio: a pausa gravada no Redis e por (fonte, tenant) e nao
      // pode contaminar os outros testes deste arquivo.
      const tenantC = (
        await admin.query<{ id: string }>(
          `INSERT INTO tenants (name, slug) VALUES ('Meta E2E C', 'meta-e2e-c') RETURNING id`,
        )
      ).rows[0].id;
      const managerC = await managerToken(tenantC);
      await connections.upsertConnection(
        tenantC,
        {
          provider: 'meta_ads',
          externalAccountId: 'fb-user-C',
          externalAccountName: 'Conta C',
          scopes: null,
          tokenExpiresAt: null,
          refreshAt: null,
          createdBy: null,
        },
        { accessToken: 'TOKEN-DO-TENANT-C', refreshToken: null },
      );

      graph.setMode('throttle-once');
      const before = graph.calls.length;
      const started = Date.now();

      // MESMA conta que o tenant A ja ingeriu (e cacheou): se a chave de cache
      // nao incluisse o tenant, o C serviria a resposta do A e nao faria
      // chamada nenhuma — a contagem abaixo e o que prova que nao serve.
      const outcome = await ingest(managerC, tenantC, AD_ACCOUNT);

      graph.setMode('ok');
      // Retomou: o job terminou bem apesar do 429 no meio.
      expect(outcome).toEqual({
        status: 'succeeded',
        pointsIngested: EXPECTED_POINTS,
      });
      // Esperou de verdade (Retry-After: 1) antes de repetir a chamada.
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
      // 4 niveis + 1 tentativa perdida no 429.
      expect(graph.calls.length).toBe(before + LEVELS.length + 1);
      expect(await countPoints(tenantC)).toBe(EXPECTED_POINTS);
    });
  });

  describe('isolamento por tenant', () => {
    it('🔒 tenant SEM conexao Meta nao ingere nada (e nao ve os dados de A)', async () => {
      // O cofre e consultado com o tenant do JOB: o tenant B nao alcanca a
      // conexao do A nem por engano — para ele, simplesmente nao existe token.
      await expect(ingest(managerB, tenantB, AD_ACCOUNT)).rejects.toThrow();

      expect(await lastJobError(tenantB)).toEqual({
        status: 'failed',
        last_error: 'sem conexao ativa de meta_ads para este tenant',
      });
      expect(await countPoints(tenantB)).toBe(0);

      const visivel = await request(app.getHttpServer())
        .get('/etl/metrics')
        .query({ source: 'meta_ads' })
        .set('Authorization', `Bearer ${managerB}`)
        .expect(200);
      expect(visivel.body).toEqual([]);
      // ...e o A segue intacto.
      expect(await countPoints(tenantA)).toBe(EXPECTED_POINTS);
    });
  });

  describe('validacao no enfileiramento', () => {
    it('ad account invalido vira 400 na hora (nao um job failed depois)', async () => {
      await request(app.getHttpServer())
        .post('/etl/jobs')
        .set('Authorization', `Bearer ${managerA}`)
        .send({
          source: 'meta_ads',
          accountId: '../../me',
          windowStart: WINDOW_START,
          windowEnd: WINDOW_END,
          granularity: 'day',
        })
        .expect(400);
    });

    it('granularidade hour falha com motivo claro (o Insights e diario)', async () => {
      const res = await request(app.getHttpServer())
        .post('/etl/jobs')
        .set('Authorization', `Bearer ${managerA}`)
        .send({
          source: 'meta_ads',
          accountId: AD_ACCOUNT,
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
});
