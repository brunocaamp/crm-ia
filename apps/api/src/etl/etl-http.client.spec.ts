import type { HttpService } from '@nestjs/axios';
import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import type { EtlCacheService } from './etl-cache.service';
import { EtlHttpClient, EtlHttpError } from './etl-http.client';
import type { RateLimitGuard } from './rate-limit.guard';

interface FakeResponse {
  status: number;
  data?: unknown;
  headers?: Record<string, string>;
}

// Cada dependencia e um jest.fn autonomo (padrao do repo — asserts usam a
// referencia direta e evitam unbound-method).
function build(responses: Array<FakeResponse | Error>) {
  const calls: AxiosRequestConfig[] = [];
  const request = jest.fn((config: AxiosRequestConfig) => {
    calls.push(config);
    const next = responses.shift();
    if (next === undefined) {
      throw new Error('resposta falsa nao configurada');
    }
    if (next instanceof Error) {
      return Promise.reject(next);
    }
    return Promise.resolve({
      status: next.status,
      data: next.data ?? { ok: true },
      headers: next.headers ?? {},
    } as AxiosResponse);
  });
  const http = { axiosRef: { request } } as unknown as HttpService;

  const beforeRequest = jest.fn(() => Promise.resolve(0));
  const afterResponse = jest.fn(() => Promise.resolve(null));
  const pause = jest.fn(() => Promise.resolve());
  const guard = {
    beforeRequest,
    afterResponse,
    pause,
  } as unknown as RateLimitGuard;

  const store = new Map<string, unknown>();
  const cacheGet = jest.fn((key: string) =>
    Promise.resolve(store.has(key) ? store.get(key) : null),
  );
  const cacheSet = jest.fn((key: string, value: unknown) => {
    store.set(key, value);
    return Promise.resolve();
  });
  const cacheKey = jest.fn(
    (source: string, tenantId: string, parts: unknown) =>
      `etl:cache:${source}:${tenantId}:${JSON.stringify(parts)}`,
  );
  const cache = {
    get: cacheGet,
    set: cacheSet,
    key: cacheKey,
  } as unknown as EtlCacheService;

  const slept: number[] = [];
  const sleep = (ms: number) => {
    slept.push(ms);
    return Promise.resolve();
  };

  return {
    client: new EtlHttpClient(http, guard, cache, sleep),
    calls,
    request,
    beforeRequest,
    afterResponse,
    pause,
    cacheSet,
    slept,
    store,
  };
}

const baseOpts = {
  source: 'fake',
  tenantId: 'tenant-A',
  url: 'https://provider.test/insights',
};

describe('EtlHttpClient', () => {
  const savedEnv = { ...process.env };
  beforeEach(() => {
    process.env.ETL_BACKOFF_BASE_MS = '500';
    process.env.ETL_BACKOFF_MAX_MS = '8000';
    process.env.ETL_MAX_RETRIES = '3';
  });
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('CRITERIO: ao tomar 429, ESPERA e RETOMA (2a tentativa devolve os dados)', async () => {
    const { client, request, slept } = build([
      { status: 429, headers: { 'retry-after': '2' } },
      { status: 200, data: { rows: [1, 2, 3] } },
    ]);

    const result = await client.request<{ rows: number[] }>(baseOpts);

    expect(result).toEqual({ rows: [1, 2, 3] });
    expect(request).toHaveBeenCalledTimes(2);
    // Honrou o Retry-After do provedor (2s), nao o exponencial (500ms).
    expect(slept).toEqual([2000]);
  });

  it('429 tambem pausa a fonte/tenant para as chamadas paralelas', async () => {
    const { client, pause } = build([
      { status: 429, headers: { 'retry-after': '2' } },
      { status: 200 },
    ]);

    await client.request(baseOpts);

    expect(pause).toHaveBeenCalledWith('fake', 'tenant-A', 2000);
  });

  // F2-T4: nem todo provedor manda `Retry-After`. O Google Ads devolve 429 com
  // o tempo de espera ANINHADO NO CORPO do erro de quota — sem este gancho o
  // backoff chutaria a espera e bateria na porta fechada de novo.
  it('CRITERIO: o delay declarado no CORPO alimenta a espera', async () => {
    const { client, slept, request } = build([
      { status: 429, data: { error: { retryDelay: '3s' } } },
      { status: 200, data: { ok: true } },
    ]);

    await client.request({
      ...baseOpts,
      retryDelayFromBody: (payload) =>
        (payload as { error?: { retryDelay?: string } }).error?.retryDelay ===
        '3s'
          ? 3
          : null,
    });

    expect(request).toHaveBeenCalledTimes(2);
    expect(slept).toEqual([3000]);
  });

  // A pausa e o sleep respondem a perguntas diferentes: quanto a FONTE fica
  // fechada vs. quanto o WORKER pode dormir numa tentativa. Antes da F2-T4 a
  // pausa herdava o teto do backoff, entao um bloqueio de 60s virava pausa de
  // 8s — e a chamada seguinte batia na porta fechada.
  it('a pausa segue o tempo DECLARADO, nao o teto do backoff', async () => {
    const { client, pause, slept } = build([
      { status: 429, headers: { 'retry-after': '60' } },
      { status: 200 },
    ]);

    await client.request(baseOpts);

    expect(pause).toHaveBeenCalledWith('fake', 'tenant-A', 60000);
    // O worker nao dorme 60s numa tentativa: o teto do backoff vale para o
    // sleep, e o `beforeRequest` absorve o resto em fatias.
    expect(slept).toEqual([8000]);
  });

  it('sem Retry-After usa backoff exponencial e retoma', async () => {
    const { client, slept } = build([
      { status: 503 },
      { status: 503 },
      { status: 200 },
    ]);

    await client.request(baseOpts);

    expect(slept).toHaveLength(2);
    // 1a espera ~500ms (+jitter), 2a ~1000ms (+jitter): cresce.
    expect(slept[0]).toBeGreaterThanOrEqual(500);
    expect(slept[1]).toBeGreaterThan(slept[0]);
    expect(slept[1]).toBeLessThanOrEqual(8000);
  });

  it('esgotadas as tentativas, lanca EtlHttpError sem o corpo cru', async () => {
    const secret = 'access_token=SEGREDO-QUE-NAO-PODE-VAZAR';
    // 4 respostas = tentativa inicial + os 3 retries (ETL_MAX_RETRIES=3).
    const { client } = build(
      Array.from({ length: 4 }, () => ({ status: 500, data: secret })),
    );

    const error = await client.request(baseOpts).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(EtlHttpError);
    expect((error as EtlHttpError).status).toBe(500);
    expect((error as EtlHttpError).message).toBe('a fonte respondeu 500');
    // O corpo da resposta (que traria o segredo) nunca entra na mensagem.
    expect((error as EtlHttpError).message).not.toContain('SEGREDO');
  });

  it('erro 4xx nao-retryable falha na hora, sem ecoar o corpo', async () => {
    const { client, request } = build([
      { status: 403, data: { error: { message: 'token=SEGREDO' } } },
    ]);

    await expect(client.request(baseOpts)).rejects.toThrow(
      'a fonte respondeu 403',
    );
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('consulta a guarda proativa ANTES e alimenta ela DEPOIS de cada resposta', async () => {
    const { client, beforeRequest, afterResponse } = build([
      { status: 200, headers: { 'x-app-usage': '{"call_count":95}' } },
    ]);

    await client.request(baseOpts);

    expect(beforeRequest).toHaveBeenCalledWith('fake', 'tenant-A');
    expect(afterResponse).toHaveBeenCalledWith(
      'fake',
      'tenant-A',
      expect.objectContaining({ 'x-app-usage': '{"call_count":95}' }),
    );
  });

  it('cache-hit nao refaz o request', async () => {
    const { client, request } = build([{ status: 200, data: { rows: [7] } }]);

    const first = await client.request(baseOpts);
    const second = await client.request(baseOpts);

    expect(second).toEqual(first);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('ISOLAMENTO: o cache de um tenant nunca serve outro', async () => {
    const { client, request } = build([
      { status: 200, data: { rows: ['dados-do-A'] } },
      { status: 200, data: { rows: ['dados-do-B'] } },
    ]);

    const a = await client.request(baseOpts);
    const b = await client.request({ ...baseOpts, tenantId: 'tenant-B' });

    expect(a).toEqual({ rows: ['dados-do-A'] });
    expect(b).toEqual({ rows: ['dados-do-B'] });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('cacheTtlSeconds=0 desliga o cache', async () => {
    const { client, request, cacheSet } = build([
      { status: 200 },
      { status: 200 },
    ]);

    const opts = { ...baseOpts, cacheTtlSeconds: 0 };
    await client.request(opts);
    await client.request(opts);

    expect(request).toHaveBeenCalledTimes(2);
    expect(cacheSet).not.toHaveBeenCalled();
  });

  it('falha de transporte tambem faz retry e nao vaza a mensagem do axios', async () => {
    const { client, request, slept } = build([
      new Error('connect ECONNREFUSED https://user:senha@provider.test'),
      { status: 200, data: { rows: [] } },
    ]);

    await expect(client.request(baseOpts)).resolves.toEqual({ rows: [] });
    expect(request).toHaveBeenCalledTimes(2);
    expect(slept).toHaveLength(1);
  });

  it('transporte falhando ate o fim vira EtlHttpError generico', async () => {
    const { client } = build([
      new Error('senha-no-erro'),
      new Error('senha-no-erro'),
      new Error('senha-no-erro'),
      new Error('senha-no-erro'),
    ]);

    await expect(client.request(baseOpts)).rejects.toThrow(
      'falha de transporte ao chamar a fonte',
    );
  });
});
