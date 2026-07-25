import type Redis from 'ioredis';
import { RateLimitGuard } from './rate-limit.guard';

// Redis falso com semantica de SET PX + PTTL (o que a guarda usa).
function fakeRedis() {
  const store = new Map<string, { value: string; expiresAt: number }>();
  let now = 1_000_000;
  const redis = {
    set: jest.fn((key: string, value: string, _px: string, ttlMs: number) => {
      store.set(key, { value, expiresAt: now + ttlMs });
      return 'OK';
    }),
    pttl: jest.fn((key: string) => {
      const entry = store.get(key);
      if (!entry) {
        return -2; // chave inexistente
      }
      return Math.max(0, entry.expiresAt - now);
    }),
  } as unknown as Redis;
  return { redis, store, advance: (ms: number) => (now += ms) };
}

function build() {
  const { redis, store, advance } = fakeRedis();
  const slept: number[] = [];
  // O sleep falso AVANCA o relogio falso: o guard re-checa o TTL a cada fatia,
  // entao um sleep que nao passa o tempo giraria em falso.
  const sleep = (ms: number) => {
    slept.push(ms);
    advance(ms);
    return Promise.resolve();
  };
  const total = () => slept.reduce((sum, ms) => sum + ms, 0);
  return {
    guard: new RateLimitGuard(redis, sleep),
    store,
    slept,
    advance,
    total,
  };
}

describe('RateLimitGuard', () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('uso acima do limiar => pausa proativa gravada', async () => {
    const { guard, store } = build();

    const ratio = await guard.afterResponse('meta_ads', 'tenant-A', {
      'x-app-usage': JSON.stringify({ call_count: 95 }),
    });

    expect(ratio).toBeCloseTo(0.95);
    expect(store.has('etl:rl:meta_ads:tenant-A')).toBe(true);
  });

  it('uso abaixo do limiar nao pausa nada', async () => {
    const { guard, store } = build();

    await guard.afterResponse('meta_ads', 'tenant-A', {
      'x-app-usage': JSON.stringify({ call_count: 10 }),
    });

    expect(store.size).toBe(0);
  });

  it('sem headers de uso nao pausa (telemetria ausente nao bloqueia)', async () => {
    const { guard, store } = build();

    const ratio = await guard.afterResponse('meta_ads', 'tenant-A', {});

    expect(ratio).toBeNull();
    expect(store.size).toBe(0);
  });

  it('o request seguinte ESPERA o resto da janela de pausa', async () => {
    process.env.ETL_RATE_LIMIT_COOLDOWN_SECONDS = '20';
    const { guard, slept, advance } = build();
    await guard.afterResponse('meta_ads', 'tenant-A', {
      'x-app-usage': JSON.stringify({ call_count: 95 }),
    });

    advance(5_000); // 5s se passaram da janela de 20s
    const waited = await guard.beforeRequest('meta_ads', 'tenant-A');

    expect(waited).toBe(15_000);
    expect(slept).toEqual([15_000]);
  });

  it('sem pausa ativa, o request nao espera', async () => {
    const { guard, slept } = build();
    expect(await guard.beforeRequest('meta_ads', 'tenant-A')).toBe(0);
    expect(slept).toEqual([]);
  });

  it('ISOLAMENTO: pausar o tenant A nao segura o tenant B', async () => {
    const { guard, slept } = build();
    await guard.afterResponse('meta_ads', 'tenant-A', {
      'x-app-usage': JSON.stringify({ call_count: 99 }),
    });

    const waitedB = await guard.beforeRequest('meta_ads', 'tenant-B');

    expect(waitedB).toBe(0);
    expect(slept).toEqual([]);
    // ...e o A continua pausado.
    expect(await guard.beforeRequest('meta_ads', 'tenant-A')).toBeGreaterThan(
      0,
    );
  });

  it('a pausa e por fonte: outra fonte do mesmo tenant segue livre', async () => {
    const { guard } = build();
    await guard.afterResponse('meta_ads', 'tenant-A', {
      'x-app-usage': JSON.stringify({ call_count: 99 }),
    });
    expect(await guard.beforeRequest('gsc', 'tenant-A')).toBe(0);
  });

  it('espera a janela INTEIRA, re-checando o TTL a cada fatia', async () => {
    process.env.ETL_RATE_LIMIT_COOLDOWN_SECONDS = '60';
    const { guard, slept } = build();
    await guard.afterResponse('meta_ads', 'tenant-A', {
      'x-app-usage': JSON.stringify({ call_count: 95 }),
    });

    const waited = await guard.beforeRequest('meta_ads', 'tenant-A');

    // Cooldown (60s) > fatia (30s): sem o re-check, a pausa vazaria depois de
    // 30s e a request sairia com 95% do orcamento queimado.
    expect(waited).toBe(60_000);
    expect(slept).toEqual([30_000, 30_000]);
  });

  it('a espera total tem teto (nao prende o worker para sempre)', async () => {
    const { guard, total } = build();
    await guard.pause('meta_ads', 'tenant-A', 60 * 60 * 1000); // 1 hora

    // Teto total de 5min por chamada; passado isso o backoff reativo assume.
    expect(await guard.beforeRequest('meta_ads', 'tenant-A')).toBe(300_000);
    expect(total()).toBe(300_000);
  });
});
