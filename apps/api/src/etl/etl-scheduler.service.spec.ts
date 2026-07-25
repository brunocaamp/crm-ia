import type { EventEnvelope } from '@crm-ia/shared';
import type Redis from 'ioredis';
import type { EventPublisher } from '../bus/event-bus.interface';
import type { EtlJobsService, EtlJobRow } from './etl-jobs.service';
import {
  computeWindow,
  ETL_JOB_REQUESTED_TOPIC,
  EtlSchedulerService,
  type ScheduleConfig,
} from './etl-scheduler.service';

const LOCK_KEY = 'etl:schedule:lock';
const DAY_CONFIG: ScheduleConfig = {
  granularity: 'day',
  intervalSeconds: 3600,
  lookbackPeriods: 3,
};

// Redis falso com ZSET + hash + lock (NX), suficiente para o scheduler.
function fakeRedis() {
  const zset = new Map<string, number>();
  const hash = new Map<string, string>();
  const kv = new Map<string, string>();
  const redis = {
    zadd: jest.fn((_key: string, score: string, m: string) => {
      zset.set(m, Number(score));
      return 1;
    }),
    zrem: jest.fn((_key: string, m: string) => (zset.delete(m) ? 1 : 0)),
    zrangebyscore: jest.fn(
      (
        _key: string,
        _min: string,
        max: number,
        _limit: string,
        offset: number,
        count: number,
      ) =>
        [...zset.entries()]
          .filter(([, s]) => s <= Number(max))
          .sort((a, b) => a[1] - b[1])
          .map(([m]) => m)
          .slice(offset, offset + count),
    ),
    hset: jest.fn((_key: string, field: string, value: string) => {
      hash.set(field, value);
      return 1;
    }),
    hget: jest.fn((_key: string, field: string) => hash.get(field) ?? null),
    hdel: jest.fn((_key: string, field: string) =>
      hash.delete(field) ? 1 : 0,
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
    eval: jest.fn((_s: string, _n: number, key: string, token: string) => {
      if (kv.get(key) === token) {
        kv.delete(key);
        return 1;
      }
      return 0;
    }),
  } as unknown as Redis;
  return { redis, zset, hash, kv };
}

function build() {
  const { redis, zset, hash, kv } = fakeRedis();

  let seq = 0;
  const enqueue = jest.fn((tenantId: string, input: { source: string }) => {
    seq += 1;
    return Promise.resolve({
      id: `job-${seq}`,
      tenantId,
      source: input.source,
      accountId: 'acc-1',
    } as EtlJobRow);
  });
  const jobs = { enqueue } as unknown as EtlJobsService;

  const published: Array<{ topic: string; envelope: EventEnvelope<unknown> }> =
    [];
  const publish = jest.fn((topic: string, envelope: EventEnvelope<unknown>) => {
    published.push({ topic, envelope });
    return Promise.resolve();
  });
  const eventBus: EventPublisher = { publish };

  const scheduler = new EtlSchedulerService(redis, eventBus, jobs);
  return { scheduler, enqueue, published, zset, hash, kv };
}

describe('computeWindow', () => {
  it('so puxa periodos COMPLETOS (nao ingere o dia em curso)', () => {
    const now = new Date('2026-07-25T13:47:00Z');
    const { start, end } = computeWindow(now, DAY_CONFIG);

    expect(end.toISOString()).toBe('2026-07-25T00:00:00.000Z');
    // lookback de 3 dias.
    expect(start.toISOString()).toBe('2026-07-22T00:00:00.000Z');
  });

  it('granularidade hora trunca na hora', () => {
    const { start, end } = computeWindow(new Date('2026-07-25T13:47:00Z'), {
      granularity: 'hour',
      intervalSeconds: 600,
      lookbackPeriods: 2,
    });

    expect(end.toISOString()).toBe('2026-07-25T13:00:00.000Z');
    expect(start.toISOString()).toBe('2026-07-25T11:00:00.000Z');
  });
});

describe('EtlSchedulerService', () => {
  const NOW = new Date('2026-07-25T12:00:00Z').getTime();

  it('runDue enfileira SO as fontes vencidas e publica no bus', async () => {
    const { scheduler, enqueue, published } = build();
    await scheduler.enroll(
      'tenant-A',
      'fake',
      'acc-1',
      DAY_CONFIG,
      new Date(NOW - 1000),
    );
    await scheduler.enroll(
      'tenant-B',
      'fake',
      'acc-9',
      DAY_CONFIG,
      new Date(NOW + 1e9),
    );

    const summary = await scheduler.runDue(NOW);

    expect(summary.skippedLock).toBe(false);
    expect(summary.processed).toBe(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      'tenant-A',
      expect.objectContaining({ source: 'fake', accountId: 'acc-1' }),
    );
    expect(published).toHaveLength(1);
    expect(published[0].topic).toBe(ETL_JOB_REQUESTED_TOPIC);
    // O tenant viaja no ENVELOPE (o worker le dali, nunca do payload).
    expect(published[0].envelope.tenantId).toBe('tenant-A');
  });

  it('reagenda a fonte processada pelo intervalo dela; a futura fica intocada', async () => {
    const { scheduler, zset } = build();
    await scheduler.enroll(
      'tenant-A',
      'fake',
      'acc-1',
      DAY_CONFIG,
      new Date(NOW - 1000),
    );
    await scheduler.enroll(
      'tenant-B',
      'fake',
      'acc-9',
      DAY_CONFIG,
      new Date(NOW + 1e9),
    );

    await scheduler.runDue(NOW);

    expect(zset.get('tenant-A:fake:acc-1')).toBe(NOW + 3600 * 1000);
    expect(zset.get('tenant-B:fake:acc-9')).toBe(NOW + 1e9);
  });

  it('a janela enfileirada e a calculada (periodos completos + lookback)', async () => {
    const { scheduler, enqueue } = build();
    await scheduler.enroll(
      'tenant-A',
      'fake',
      'acc-1',
      DAY_CONFIG,
      new Date(NOW - 1000),
    );

    await scheduler.runDue(NOW);

    expect(enqueue).toHaveBeenCalledWith('tenant-A', {
      source: 'fake',
      accountId: 'acc-1',
      granularity: 'day',
      windowStart: new Date('2026-07-22T00:00:00Z'),
      windowEnd: new Date('2026-07-25T00:00:00Z'),
    });
  });

  it('single-flight: com o lock tomado, runDue pula sem enfileirar', async () => {
    const { scheduler, enqueue, kv } = build();
    await scheduler.enroll(
      'tenant-A',
      'fake',
      'acc-1',
      DAY_CONFIG,
      new Date(NOW - 1000),
    );
    kv.set(LOCK_KEY, 'outra-replica');

    const summary = await scheduler.runDue(NOW);

    expect(summary.skippedLock).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('libera o lock ao terminar (a proxima rodada consegue adquirir)', async () => {
    const { scheduler, kv } = build();
    await scheduler.runDue(NOW);
    expect(kv.has(LOCK_KEY)).toBe(false);
  });

  it('unenroll tira do agendamento e da config', async () => {
    const { scheduler, enqueue, zset, hash } = build();
    await scheduler.enroll(
      'tenant-A',
      'fake',
      'acc-1',
      DAY_CONFIG,
      new Date(NOW - 1000),
    );

    await scheduler.unenroll('tenant-A', 'fake', 'acc-1');
    await scheduler.runDue(NOW);

    expect(zset.size).toBe(0);
    expect(hash.size).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('membro orfao (config perdida) sai do agendamento em vez de rodar errado', async () => {
    const { scheduler, enqueue, zset, hash } = build();
    await scheduler.enroll(
      'tenant-A',
      'fake',
      'acc-1',
      DAY_CONFIG,
      new Date(NOW - 1000),
    );
    hash.clear();

    await scheduler.runDue(NOW);

    expect(enqueue).not.toHaveBeenCalled();
    expect(zset.size).toBe(0);
  });

  it('enqueueAndPublish e o caminho unico: cria o job E publica o evento', async () => {
    const { scheduler, published } = build();

    const job = await scheduler.enqueueAndPublish('tenant-A', {
      source: 'fake',
      accountId: 'acc-1',
      windowStart: new Date('2026-07-01T00:00:00Z'),
      windowEnd: new Date('2026-07-02T00:00:00Z'),
      granularity: 'day',
    });

    expect(published).toHaveLength(1);
    expect(published[0].envelope.payload).toEqual({
      jobId: job.id,
      source: 'fake',
      accountId: 'acc-1',
    });
  });
});
