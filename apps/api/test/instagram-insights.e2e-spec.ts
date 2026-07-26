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

// e2e do adapter Instagram Insights (F2-T5). Prova os criterios de aceite do
// card com a CADEIA INTEIRA de verdade — cofre da F2-T1 -> adapter ->
// EtlHttpClient (guarda de rate-limit + backoff + cache) -> axios -> sink ->
// hypertable. O unico pedaco falso e o Graph, que roda como servidor HTTP local.
//
// O que este arquivo exercita e nenhum e2e anterior podia: os TRES formatos de
// resposta do IG na mesma rodada (serie diaria, agregado de periodo e lifetime
// de post), o `end_time` que aponta para o FIM da janela de 24h, e o limite de
// conteudo do IG chegando como HTTP 400 com codigo no corpo.
//
// Requer o docker compose (Postgres com TimescaleDB + Redis) + migrations.

const MIGRATION_DATABASE_URL =
  process.env.MIGRATION_DATABASE_URL ??
  'postgresql://crm_ia:change-me@localhost:5432/crm_ia';
const PASSWORD = 'correct horse battery staple';

const IG_USER_ID = '17841400000000000';
const DAY_MS = 24 * 3600 * 1000;

// Janela de 2 dias terminando na meia-noite de hoje: e o formato que o scheduler
// produz, e o unico em que o gauge de seguidores (total "agora") entra.
const WINDOW_END = Math.floor(Date.now() / DAY_MS) * DAY_MS;
const WINDOW_START = WINDOW_END - 2 * DAY_MS;

const SERIES_METRICS = ['reach', 'impressions', 'follower_count'];
const PERIOD_METRICS = ['likes', 'comments'];
const MEDIA_METRICS = ['reach', 'likes'];
const MEDIA_COUNT = 2;

//  serie: 3 metricas x 2 dias        = 6
//  periodo: 2 metricas x 2 dias      = 4
//  seguidores (total, gauge)         = 1
//  posts: 2 posts x 2 metricas       = 4
const EXPECTED_POINTS = 6 + 4 + 1 + MEDIA_COUNT * MEDIA_METRICS.length;

jest.setTimeout(90000);

interface Tokens {
  accessToken: string;
}

interface RecordedCall {
  path: string;
  query: URLSearchParams;
  authorization: string | undefined;
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

// Servidor Graph falso.
function startFakeGraph() {
  const calls: RecordedCall[] = [];
  let mode: 'ok' | 'throttle-once' = 'ok';
  let throttled = false;
  let mediaReach = 900;

  const server: Server = createServer((req: IncomingMessage, res): void => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const query = url.searchParams;
    calls.push({
      path: url.pathname,
      query,
      authorization: req.headers.authorization,
    });

    if (mode === 'throttle-once' && !throttled) {
      throttled = true;
      // 🔒 O limite de conteudo do IG NAO chega como 429: vem em HTTP 400 com o
      // codigo no corpo, e o tempo de bloqueio no header de Business Use Case.
      res.writeHead(400, {
        'content-type': 'application/json',
        'x-business-use-case-usage': JSON.stringify({
          '1234567890': [
            {
              type: 'instagram',
              call_count: 100,
              estimated_time_to_regain_access: 1,
            },
          ],
        }),
      });
      res.end(
        JSON.stringify({
          error: { code: 4, message: 'Application request limit reached' },
        }),
      );
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });

    // Total de seguidores: no do usuario, sem insights.
    if (query.get('fields') === 'followers_count') {
      res.end(JSON.stringify({ followers_count: 5321, id: IG_USER_ID }));
      return;
    }

    // Listagem de midia com field expansion — as metricas dos posts vem DENTRO.
    if (url.pathname.endsWith('/media')) {
      const nodes = Array.from({ length: MEDIA_COUNT }, (_, index) => ({
        id: `1789500000000000${index}`,
        timestamp: new Date(WINDOW_START + 3600_000).toISOString(),
        insights: {
          data: MEDIA_METRICS.map((metric) => ({
            name: metric,
            period: 'lifetime',
            values: [{ value: metric === 'reach' ? mediaReach : 64 }],
          })),
        },
      }));
      res.end(JSON.stringify({ data: nodes }));
      return;
    }

    const metrics = (query.get('metric') ?? '').split(',').filter(Boolean);
    const since = Number(query.get('since')) * 1000;
    const until = Number(query.get('until')) * 1000;

    // Agregado do periodo: UM numero para a janela pedida, sem end_time.
    if (query.get('metric_type') === 'total_value') {
      res.end(
        JSON.stringify({
          data: metrics.map((name) => ({
            name,
            period: 'day',
            total_value: { value: name === 'likes' ? 42 : 7 },
          })),
        }),
      );
      return;
    }

    // Serie diaria. O `end_time` marca o FIM da janela de 24h e vem normalizado
    // para +0000 — aqui simulando uma conta em fuso NEGATIVO (UTC-3), que e a
    // forma que mais engana: o valor do dia D chega com end_time em D+1.
    res.end(
      JSON.stringify({
        data: metrics.map((name) => ({
          name,
          period: 'day',
          values: Array.from(
            { length: Math.round((until - since) / DAY_MS) },
            (_, index) => ({
              value: name === 'reach' ? 1200 + index : 37,
              end_time: new Date(
                since + (index + 1) * DAY_MS + 3 * 3600_000,
              ).toISOString(),
            }),
          ),
        })),
      }),
    );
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
    growMedia: () => {
      mediaReach = 1500;
    },
  };
}

describe('Instagram Insights adapter (e2e)', () => {
  let app: INestApplication<App>;
  let admin: Pool;
  let redis: Redis;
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
        `DELETE FROM ${table} WHERE tenant_id IN (SELECT id FROM tenants WHERE slug LIKE 'ig-e2e-%')`,
      );
    }
    await admin.query(`DELETE FROM users WHERE email LIKE 'ig-e2e-%'`);
    await admin.query(`DELETE FROM tenants WHERE slug LIKE 'ig-e2e-%'`);
  }

  async function managerToken(tenantId: string): Promise<string> {
    const email = `ig-e2e-${randomUUID()}@example.com`;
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
        provider: 'instagram_insights',
        externalAccountId: `ig-user-${tenantId}`,
        externalAccountName: 'Perfil',
        scopes: 'instagram_basic,instagram_manage_insights',
        tokenExpiresAt: new Date(Date.now() + 60 * DAY_MS),
        refreshAt: new Date(Date.now() + 50 * DAY_MS),
        createdBy: null,
      },
      { accessToken, refreshToken: null },
    );
  }

  async function ingest(token: string, tenantId: string) {
    const res = await request(app.getHttpServer())
      .post('/etl/jobs')
      .set('Authorization', `Bearer ${token}`)
      .send({
        source: 'instagram_insights',
        accountId: IG_USER_ID,
        windowStart: new Date(WINDOW_START).toISOString(),
        windowEnd: new Date(WINDOW_END).toISOString(),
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

  // O cache e por (fonte, tenant, request). Limpar e o que permite provar que
  // reprocessar ATUALIZA o lifetime do post em vez de duplicar.
  async function clearCache(tenantId: string): Promise<void> {
    const keys = await redis.keys(`etl:cache:instagram_insights:${tenantId}:*`);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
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
    graph = startFakeGraph();
    process.env.META_GRAPH_BASE_URL = await graph.ready;
    process.env.INSTAGRAM_LEVELS = 'account,media';
    process.env.INSTAGRAM_SERIES_METRICS = SERIES_METRICS.join(',');
    process.env.INSTAGRAM_PERIOD_METRICS = PERIOD_METRICS.join(',');
    process.env.INSTAGRAM_MEDIA_METRICS = MEDIA_METRICS.join(',');
    process.env.INSTAGRAM_CACHE_TTL_SECONDS = '21600';
    // O BUC declara bloqueio em MINUTOS: sem este teto o teste esperaria 60s.
    // Serve tambem para provar que o teto e respeitado.
    process.env.ETL_RATE_LIMIT_MAX_PAUSE_SECONDS = '2';

    admin = new Pool({ connectionString: MIGRATION_DATABASE_URL });
    await cleanup();
    const seeded = await admin.query<{ id: string }>(
      `INSERT INTO tenants (name, slug) VALUES
         ('IG E2E A', 'ig-e2e-a'), ('IG E2E B', 'ig-e2e-b')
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

    managerA = await managerToken(tenantA);
    managerB = await managerToken(tenantB);
    await seedConnection(tenantA, 'TOKEN-DO-TENANT-A');
  });

  afterAll(async () => {
    process.env = { ...savedEnv };
    await cleanup();
    await admin.end();
    await app.close();
    await new Promise<void>((resolve) => graph.server.close(() => resolve()));
  });

  describe('ingestao ponta a ponta', () => {
    it('CRITERIO: os tres formatos viram metrica no Timescale', async () => {
      const outcome = await ingest(managerA, tenantA);

      expect(outcome).toEqual({
        status: 'succeeded',
        pointsIngested: EXPECTED_POINTS,
      });
      expect(await countPoints(tenantA)).toBe(EXPECTED_POINTS);
    });

    // 🔴 O ponto de maior risco do card: `end_time` marca o FIM da janela de
    // 24h. Se a conversao estivesse errada, a serie inteira estaria um dia
    // deslocada — e o numero pareceria certo.
    it('serie diaria: o valor cai no DIA CERTO (end_time e o fim da janela)', async () => {
      const res = await admin.query<{ dia: string; value: string }>(
        `SELECT to_char(ts, 'YYYY-MM-DD') AS dia, value FROM metric_points
         WHERE tenant_id = $1 AND metric = 'reach'
           AND dimensions->>'level' = 'account'
         ORDER BY ts`,
        [tenantA],
      );

      expect(res.rows.map((row) => row.dia)).toEqual([
        isoDay(WINDOW_START),
        isoDay(WINDOW_START + DAY_MS),
      ]);
      expect(Number(res.rows[0].value)).toBe(1200);
    });

    it('follower_count vira followers_gained, e o total vira followers', async () => {
      const res = await admin.query<{ metric: string; value: string }>(
        `SELECT metric, value FROM metric_points
         WHERE tenant_id = $1 AND metric IN ('followers', 'followers_gained')
         ORDER BY metric, ts`,
        [tenantA],
      );

      // 1 total (gauge, ultimo dia completo) + 2 dias de ganho.
      expect(res.rows.map((row) => row.metric)).toEqual([
        'followers',
        'followers_gained',
        'followers_gained',
      ]);
      expect(Number(res.rows[0].value)).toBe(5321);
      expect(Number(res.rows[1].value)).toBe(37);
    });

    it('agregado de periodo vira um ponto por dia', async () => {
      const res = await admin.query<{ dia: string; value: string }>(
        `SELECT to_char(ts, 'YYYY-MM-DD') AS dia, value FROM metric_points
         WHERE tenant_id = $1 AND metric = 'likes'
           AND dimensions->>'level' = 'account'
         ORDER BY ts`,
        [tenantA],
      );

      expect(res.rows).toHaveLength(2);
      expect(Number(res.rows[0].value)).toBe(42);
    });

    it('🔒 post: dimensao carrega SO o media_id (nada de tipo de midia)', async () => {
      const res = await admin.query<{
        dimensions: Record<string, string>;
        ts: Date;
      }>(
        `SELECT dimensions, ts FROM metric_points
         WHERE tenant_id = $1 AND dimensions->>'level' = 'media'
           AND metric = 'reach'
         ORDER BY dimensions->>'media_id'`,
        [tenantA],
      );

      expect(res.rows).toHaveLength(MEDIA_COUNT);
      expect(res.rows[0].dimensions).toEqual({
        level: 'media',
        media_id: '17895000000000000',
      });
      // Ancorado no instante da PUBLICACAO, nao no dia da janela.
      expect(res.rows[0].ts.getTime()).toBe(WINDOW_START + 3600_000);
    });

    // ✅ CRITERIO do card: o limite do IG escala com as impressoes da conta, e
    // conta pequena tem orcamento minusculo. Reprocessar nao pode custar nada.
    it('CRITERIO: o cache evita repetir chamadas', async () => {
      const before = graph.calls.length;

      await ingest(managerA, tenantA);

      expect(graph.calls.length).toBe(before);
    });

    it('reprocessar ATUALIZA o lifetime do post, sem duplicar', async () => {
      const before = await countPoints(tenantA);
      // Sem limpar o cache, a 2a rodada nem chamaria o Graph (teste acima).
      await clearCache(tenantA);
      graph.growMedia();

      await ingest(managerA, tenantA);

      expect(await countPoints(tenantA)).toBe(before);
      const res = await admin.query<{ value: string }>(
        `SELECT value FROM metric_points
         WHERE tenant_id = $1 AND dimensions->>'level' = 'media'
           AND metric = 'reach'
         ORDER BY dimensions->>'media_id' LIMIT 1`,
        [tenantA],
      );
      // Metrica de post e lifetime: o ponto e um SNAPSHOT que se atualiza.
      expect(Number(res.rows[0].value)).toBe(1500);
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

    it('a listagem de midia usa field expansion (1 chamada para N posts)', () => {
      const media = graph.calls.filter((call) => call.path.endsWith('/media'));
      expect(media.length).toBeGreaterThan(0);
      expect(media[0].query.get('fields')).toBe(
        `id,timestamp,insights.metric(${MEDIA_METRICS.join(',')})`,
      );
      // Nenhuma chamada a /{media-id}/insights: e o que segura a cota.
      expect(
        graph.calls.some((call) => /\/1789500000000000\d\//.test(call.path)),
      ).toBe(false);
    });
  });

  describe('limite de conteudo do Instagram', () => {
    it('CRITERIO: 400 com codigo de rate-limit espera e retoma', async () => {
      // Tenant proprio: a pausa gravada no Redis e por (fonte, tenant) e nao
      // pode contaminar os outros testes deste arquivo.
      const tenantC = (
        await admin.query<{ id: string }>(
          `INSERT INTO tenants (name, slug) VALUES ('IG E2E C', 'ig-e2e-c') RETURNING id`,
        )
      ).rows[0].id;
      const managerC = await managerToken(tenantC);
      await seedConnection(tenantC, 'TOKEN-DO-TENANT-C');

      graph.setMode('throttle-once');
      const before = graph.calls.length;
      const started = Date.now();

      const outcome = await ingest(managerC, tenantC);

      graph.setMode('ok');
      // Retomou: o job terminou bem apesar do bloqueio no meio.
      expect(outcome).toEqual({
        status: 'succeeded',
        pointsIngested: EXPECTED_POINTS,
      });
      // O BUC declarou bloqueio (1 minuto), o teto cortou em 2s — e a espera
      // aconteceu de verdade.
      expect(Date.now() - started).toBeGreaterThanOrEqual(1000);
      // Uma tentativa perdida no 400 + as chamadas normais da rodada.
      expect(graph.calls.length).toBeGreaterThan(before + 1);
    });
  });

  describe('isolamento por tenant', () => {
    it('🔒 tenant SEM conexao do Instagram nao ingere nada', async () => {
      await expect(ingest(managerB, tenantB)).rejects.toThrow();

      expect(await lastJobError(tenantB)).toEqual({
        status: 'failed',
        last_error: 'sem conexao ativa de instagram_insights para este tenant',
      });
      expect(await countPoints(tenantB)).toBe(0);
      expect(await countPoints(tenantA)).toBe(EXPECTED_POINTS);
    });
  });

  describe('validacao no enfileiramento', () => {
    it('ig-user-id invalido vira 400 na hora', async () => {
      for (const accountId of ['../../me', 'me', '178414abc']) {
        await request(app.getHttpServer())
          .post('/etl/jobs')
          .set('Authorization', `Bearer ${managerA}`)
          .send({
            source: 'instagram_insights',
            accountId,
            windowStart: new Date(WINDOW_START).toISOString(),
            windowEnd: new Date(WINDOW_END).toISOString(),
            granularity: 'day',
          })
          .expect(400);
      }
    });
  });
});
