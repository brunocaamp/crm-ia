import { randomUUID } from 'node:crypto';
import type { MessageEvent } from '@nestjs/common';
import type { EventEnvelope } from '@crm-ia/shared';
import Redis from 'ioredis';
import type { Subscription } from 'rxjs';
import {
  KanbanRealtimeService,
  type KanbanRealtimeEvent,
} from './kanban-realtime.service';

// Fan-out de realtime (F3-T2) contra Redis real. Prova o criterio de aceite
// "reflete em outra sessao em tempo real" no nivel do transporte: duas sessoes
// do MESMO tenant recebem o evento; uma sessao de OUTRO tenant nao — isolamento
// pelo formato do canal (`kanban:rt:{tenant}`), nao por filtro de aplicacao.
//
// Requer Redis de pe.

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

jest.setTimeout(20000);

function envelope(tenantId: string, type: string): EventEnvelope<unknown> {
  return {
    eventId: randomUUID(),
    tenantId,
    type,
    payload: { boardId: 'board-1' },
    occurredAt: new Date().toISOString(),
  };
}

// So os eventos reais (data e objeto); ignora o heartbeat `ping` (data string).
function realEvents(received: MessageEvent[]): KanbanRealtimeEvent[] {
  return received
    .filter((e) => typeof e.data === 'object' && e.data !== null)
    .map((e) => e.data as KanbanRealtimeEvent);
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('timeout esperando entrega de pub/sub');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('KanbanRealtimeService', () => {
  let redis: Redis;
  let service: KanbanRealtimeService;
  const subscriptions: Subscription[] = [];

  beforeAll(async () => {
    redis = new Redis(REDIS_URL);
    service = new KanbanRealtimeService(redis);
    await service.onModuleInit();
  });

  afterAll(async () => {
    for (const sub of subscriptions) {
      sub.unsubscribe();
    }
    await service.onModuleDestroy();
    await redis.quit();
  });

  it('entrega o evento as DUAS sessoes do mesmo tenant e ISOLA o outro tenant', async () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();

    const sessionA1: MessageEvent[] = [];
    const sessionA2: MessageEvent[] = [];
    const sessionB: MessageEvent[] = [];

    // Duas "abas" do tenant A + uma aba do tenant B assinam ao mesmo tempo.
    subscriptions.push(
      service.stream(tenantA).subscribe((e) => sessionA1.push(e)),
      service.stream(tenantA).subscribe((e) => sessionA2.push(e)),
      service.stream(tenantB).subscribe((e) => sessionB.push(e)),
    );

    const moved = envelope(tenantA, 'kanban.card.moved');
    await service.emit(moved);

    await waitFor(
      () =>
        realEvents(sessionA1).length > 0 && realEvents(sessionA2).length > 0,
    );

    // As duas sessoes de A recebem o MESMO evento.
    for (const session of [sessionA1, sessionA2]) {
      const events = realEvents(session);
      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('kanban.card.moved');
      expect(events[0].eventId).toBe(moved.eventId);
      expect(events[0].payload).toEqual({ boardId: 'board-1' });
    }

    // 🔒 O tenant B nunca ve o evento de A.
    expect(realEvents(sessionB)).toHaveLength(0);
  });

  it('para de entregar depois que a sessao se desinscreve (teardown)', async () => {
    const tenant = randomUUID();
    const received: MessageEvent[] = [];
    const sub = service.stream(tenant).subscribe((e) => received.push(e));

    await service.emit(envelope(tenant, 'kanban.card.created'));
    await waitFor(() => realEvents(received).length > 0);
    expect(realEvents(received)).toHaveLength(1);

    sub.unsubscribe();
    await service.emit(envelope(tenant, 'kanban.card.created'));
    // Sem sessao ativa, o dispatch nao tem para quem entregar; nada novo chega.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(realEvents(received)).toHaveLength(1);
  });
});
