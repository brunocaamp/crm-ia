import type Redis from 'ioredis';
import type {
  DataSourceRefreshService,
  RefreshOutcome,
} from './data-source-refresh.service';
import { RefreshSchedulerService } from './refresh-scheduler.service';

const LOCK_KEY = 'ds:refresh:lock';

// Fake Redis com semantica de ZSET + lock (NX) suficiente para o scheduler.
function fakeRedis() {
  const zset = new Map<string, number>();
  const kv = new Map<string, string>();
  const redis = {
    zadd: jest.fn((_key: string, score: string, member: string) => {
      zset.set(member, Number(score));
      return 1;
    }),
    zrem: jest.fn((_key: string, member: string) =>
      zset.delete(member) ? 1 : 0,
    ),
    zrangebyscore: jest.fn(
      (
        _key: string,
        _min: string,
        max: number,
        _limit: string,
        offset: number,
        count: number,
      ) => {
        const now = Number(max);
        return [...zset.entries()]
          .filter(([, s]) => s <= now)
          .sort((a, b) => a[1] - b[1])
          .map(([m]) => m)
          .slice(offset, offset + count);
      },
    ),
    set: jest.fn(
      (key: string, val: string, _px: string, _ttl: number, nx?: string) => {
        if (nx === 'NX' && kv.has(key)) {
          return null;
        }
        kv.set(key, val);
        return 'OK';
      },
    ),
    eval: jest.fn((_script: string, _n: number, key: string, token: string) => {
      if (kv.get(key) === token) {
        kv.delete(key);
        return 1;
      }
      return 0;
    }),
  } as unknown as Redis;
  return { redis, zset, kv };
}

function build(outcome: (t: string, c: string) => RefreshOutcome) {
  const { redis, zset, kv } = fakeRedis();
  const refreshConnection = jest.fn((t: string, c: string) => outcome(t, c));
  const refreshService = {
    refreshConnection,
  } as unknown as jest.Mocked<DataSourceRefreshService>;
  const scheduler = new RefreshSchedulerService(redis, refreshService);
  return { scheduler, refreshConnection, zset, kv };
}

describe('RefreshSchedulerService', () => {
  const NOW = 1_000_000_000_000;

  it('runDue renova SO as conexoes vencidas (refresh_at <= now)', async () => {
    const { scheduler, refreshConnection } = build(() => ({
      status: 'refreshed',
      refreshAt: new Date(NOW + 1e9),
    }));
    // A vencida (passado); B no futuro.
    await scheduler.scheduleRefresh('tenant-A', 'conn-A', new Date(NOW - 1000));
    await scheduler.scheduleRefresh('tenant-B', 'conn-B', new Date(NOW + 1e9));

    const summary = await scheduler.runDue(NOW);

    expect(summary.skippedLock).toBe(false);
    expect(summary.processed).toBe(1);
    expect(refreshConnection).toHaveBeenCalledTimes(1);
    expect(refreshConnection).toHaveBeenCalledWith('tenant-A', 'conn-A');
  });

  it('reagenda a conexao renovada para a nova janela; a futura permanece', async () => {
    const { scheduler, zset } = build(() => ({
      status: 'refreshed',
      refreshAt: new Date(NOW + 5e9),
    }));
    await scheduler.scheduleRefresh('tenant-A', 'conn-A', new Date(NOW - 1000));
    await scheduler.scheduleRefresh('tenant-B', 'conn-B', new Date(NOW + 1e9));

    await scheduler.runDue(NOW);

    // A reagendada para o futuro; B intocada.
    expect(zset.get('tenant-A:conn-A')).toBe(NOW + 5e9);
    expect(zset.get('tenant-B:conn-B')).toBe(NOW + 1e9);
  });

  it('conexao quebrada (broken) sai do agendamento', async () => {
    const { scheduler, zset } = build(() => ({
      status: 'broken',
      reason: 'x',
    }));
    await scheduler.scheduleRefresh('tenant-A', 'conn-A', new Date(NOW - 1000));

    await scheduler.runDue(NOW);

    expect(zset.has('tenant-A:conn-A')).toBe(false);
  });

  it('conexao removida (gone) sai do agendamento', async () => {
    const { scheduler, zset } = build(() => ({ status: 'gone' }));
    await scheduler.scheduleRefresh('tenant-A', 'conn-A', new Date(NOW - 1000));

    await scheduler.runDue(NOW);

    expect(zset.has('tenant-A:conn-A')).toBe(false);
  });

  it('single-flight: com o lock ja tomado, runDue pula sem processar', async () => {
    const { scheduler, refreshConnection, kv } = build(() => ({
      status: 'gone',
    }));
    await scheduler.scheduleRefresh('tenant-A', 'conn-A', new Date(NOW - 1000));
    // Lock ja detido por outra replica.
    kv.set(LOCK_KEY, 'outra-replica');

    const summary = await scheduler.runDue(NOW);

    expect(summary.skippedLock).toBe(true);
    expect(refreshConnection).not.toHaveBeenCalled();
  });

  it('libera o lock ao terminar (proxima rodada consegue adquirir)', async () => {
    const { scheduler, kv } = build(() => ({ status: 'gone' }));
    await scheduler.runDue(NOW);
    expect(kv.has(LOCK_KEY)).toBe(false);
  });
});
