import { randomUUID } from 'node:crypto';
import type { EventEnvelope } from '@crm-ia/shared';
import Redis from 'ioredis';
import type { ConsumerHandle } from '../src/bus/event-bus.interface';
import { RedisStreamsEventBus } from '../src/bus/redis-streams.bus';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

jest.setTimeout(30000);

function makeEnvelope<T>(topic: string, payload: T): EventEnvelope<T> {
  return {
    eventId: randomUUID(),
    tenantId: 'event-bus-test-tenant',
    type: topic,
    payload,
    occurredAt: new Date().toISOString(),
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('waitFor: timeout esperando a condicao');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function withEnvOverride(
  values: Record<string, string>,
  fn: () => Promise<void>,
): Promise<void> {
  const previous: Record<string, string | undefined> = {};
  for (const key of Object.keys(values)) {
    previous[key] = process.env[key];
    process.env[key] = values[key];
  }
  try {
    await fn();
  } finally {
    for (const key of Object.keys(values)) {
      if (previous[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous[key];
      }
    }
  }
}

describe('RedisStreamsEventBus (e2e)', () => {
  let redis: Redis;
  let bus: RedisStreamsEventBus;
  const openHandles: ConsumerHandle[] = [];

  beforeAll(() => {
    redis = new Redis(REDIS_URL);
    bus = new RedisStreamsEventBus(redis);
  });

  afterEach(async () => {
    await Promise.all(openHandles.splice(0).map((h) => h.stop()));
  });

  afterAll(async () => {
    await redis.quit();
  });

  it('publishes and consumes an event (envelope round-trips intact)', async () => {
    const topic = `pub-consume-${randomUUID()}`;
    const received: EventEnvelope<{ msg: string }>[] = [];

    const handle = await bus.subscribe<{ msg: string }>(
      topic,
      'test-group',
      (envelope) => {
        received.push(envelope);
        return Promise.resolve();
      },
    );
    openHandles.push(handle);

    const envelope = makeEnvelope(topic, { msg: 'hello' });
    await bus.publish(topic, envelope);

    await waitFor(() => received.length === 1);
    expect(received[0].eventId).toBe(envelope.eventId);
    expect(received[0].tenantId).toBe('event-bus-test-tenant');
    expect(received[0].payload).toEqual({ msg: 'hello' });
  });

  it('does not duplicate the effect when the same eventId is delivered twice (idempotency)', async () => {
    const topic = `idempotency-${randomUUID()}`;
    let callCount = 0;

    const handle = await bus.subscribe(topic, 'test-group', () => {
      callCount += 1;
      return Promise.resolve();
    });
    openHandles.push(handle);

    const envelope = makeEnvelope(topic, { n: 1 });
    // duas entradas de stream DIFERENTES, mesmo eventId — simula reprocessamento.
    await bus.publish(topic, envelope);
    await bus.publish(topic, envelope);

    await waitFor(() => callCount >= 1);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(callCount).toBe(1);
  });

  it('redelivers a message when the handler fails, without losing it', async () => {
    await withEnvOverride(
      { EVENT_BUS_CLAIM_IDLE_MS: '100', EVENT_BUS_BLOCK_MS: '100' },
      async () => {
        const topic = `redelivery-${randomUUID()}`;
        let attempts = 0;

        const handle = await bus.subscribe(topic, 'test-group', () => {
          attempts += 1;
          if (attempts === 1) {
            return Promise.reject(new Error('falha simulada na 1a tentativa'));
          }
          return Promise.resolve();
        });
        openHandles.push(handle);

        await bus.publish(topic, makeEnvelope(topic, { n: 1 }));

        await waitFor(() => attempts >= 2, 10000);
        expect(attempts).toBeGreaterThanOrEqual(2);
      },
    );
  });

  it('creates the consumer group idempotently (subscribe twice on the same topic/group)', async () => {
    const topic = `busygroup-${randomUUID()}`;
    const noop = () => Promise.resolve();
    const handleA = await bus.subscribe(topic, 'test-group', noop);
    openHandles.push(handleA);
    const handleB = await bus.subscribe(topic, 'test-group', noop);
    openHandles.push(handleB);
    // se chegou aqui sem lancar BUSYGROUP, o ensureGroup tratou a corrida.
    expect(true).toBe(true);
  });
});
