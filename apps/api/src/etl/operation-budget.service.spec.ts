import type Redis from 'ioredis';
import { OperationBudgetService } from './operation-budget.service';

// Redis falso com a semantica de INCRBY/EXPIRE/GET (o que o servico usa).
function fakeRedis() {
  const store = new Map<string, number>();
  const ttl = new Map<string, number>();
  const incrby = jest.fn((key: string, count: number) => {
    const next = (store.get(key) ?? 0) + count;
    store.set(key, next);
    return Promise.resolve(next);
  });
  const expire = jest.fn((key: string, seconds: number) => {
    ttl.set(key, seconds);
    return Promise.resolve(1);
  });
  const get = jest.fn((key: string) =>
    Promise.resolve(store.has(key) ? String(store.get(key)) : null),
  );
  const redis = { incrby, expire, get } as unknown as Redis;
  return { redis, store, ttl, incrby, expire };
}

const DIA = new Date('2026-06-01T10:00:00.000Z');
const OUTRO_DIA = new Date('2026-06-02T00:30:00.000Z');

describe('OperationBudgetService', () => {
  it('consome ate o teto; a operacao que estoura devolve false', async () => {
    const { redis, store } = fakeRedis();
    const budget = new OperationBudgetService(redis);

    expect(await budget.consume('google_ads', 3, 1, DIA)).toBe(true);
    expect(await budget.consume('google_ads', 3, 1, DIA)).toBe(true);
    expect(await budget.consume('google_ads', 3, 1, DIA)).toBe(true);
    // 4a operacao: o orcamento do dia acabou.
    expect(await budget.consume('google_ads', 3, 1, DIA)).toBe(false);

    expect(store.get('etl:ops:google_ads:2026-06-01')).toBe(4);
  });

  it('o orcamento e por DIA UTC: virou o dia, zera', async () => {
    const { redis } = fakeRedis();
    const budget = new OperationBudgetService(redis);

    expect(await budget.consume('google_ads', 1, 1, DIA)).toBe(true);
    expect(await budget.consume('google_ads', 1, 1, DIA)).toBe(false);
    // Dia seguinte = outra chave = orcamento novo.
    expect(await budget.consume('google_ads', 1, 1, OUTRO_DIA)).toBe(true);
  });

  it('cada fonte tem o proprio orcamento', async () => {
    const { redis } = fakeRedis();
    const budget = new OperationBudgetService(redis);

    expect(await budget.consume('google_ads', 1, 1, DIA)).toBe(true);
    // O Google esgotou; o GSC (outra cota, outro developer token) nao.
    expect(await budget.consume('google_ads', 1, 1, DIA)).toBe(false);
    expect(await budget.consume('gsc', 1, 1, DIA)).toBe(true);
  });

  it('budget 0 (Standard access) e ilimitado e nem toca o Redis', async () => {
    const { redis, incrby } = fakeRedis();
    const budget = new OperationBudgetService(redis);

    for (let i = 0; i < 5; i += 1) {
      expect(await budget.consume('google_ads', 0, 1, DIA)).toBe(true);
    }
    expect(incrby).not.toHaveBeenCalled();
  });

  // Sem isto, uma morte do processo entre o INCR e o EXPIRE deixaria a chave
  // eterna — e o orcamento do dia nunca mais voltaria.
  it('o TTL e renovado a cada operacao (nunca fica chave eterna)', async () => {
    const { redis, ttl, expire } = fakeRedis();
    const budget = new OperationBudgetService(redis);

    await budget.consume('google_ads', 10, 1, DIA);
    await budget.consume('google_ads', 10, 1, DIA);

    expect(expire).toHaveBeenCalledTimes(2);
    expect(ttl.get('etl:ops:google_ads:2026-06-01')).toBe(48 * 3600);
  });

  it('used() le o consumo do dia (0 quando nao houve nenhum)', async () => {
    const { redis } = fakeRedis();
    const budget = new OperationBudgetService(redis);

    expect(await budget.used('google_ads', DIA)).toBe(0);
    await budget.consume('google_ads', 10, 3, DIA);
    expect(await budget.used('google_ads', DIA)).toBe(3);
  });
});
