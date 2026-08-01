import {
  Inject,
  Injectable,
  Logger,
  type MessageEvent,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { EventEnvelope } from '@crm-ia/shared';
import type Redis from 'ioredis';
import { Observable, Subject, finalize, interval, map, merge } from 'rxjs';
import { REDIS_CLIENT } from '../redis/redis.module';

// Fan-out de realtime do Kanban (F3-T2). Camada EFEMERA, separada do bus duravel
// de Redis Streams (que continua servindo automacoes/idempotencia): aqui e so
// push servidor->cliente para refletir uma mudanca de uma sessao nas outras.
//
// Transporte: Redis Pub/Sub. A sessao que MOVE manda por POST normal; as outras
// recebem por SSE (GET /kanban/stream). O SSE do browser passa pelo Route
// Handler do Next, que injeta o Bearer server-side (mesmo modelo do F1-T7).
//
// 🔒 Isolamento por tenant e o FORMATO da chave (`kanban:rt:{tenantId}`) somado
// ao roteamento por tenant no pmessage — nunca um filtro opcional. Um canal por
// tenant; um cliente so assina o seu.

const CHANNEL_PREFIX = 'kanban:rt:';
const HEARTBEAT_MS = 25_000;

// Projecao compacta que trafega no canal (e no SSE): so o topico, o id do evento
// (dedup no cliente) e o payload de ids do F3-T1 — o cliente refetch o board.
export interface KanbanRealtimeEvent {
  type: string;
  eventId: string;
  payload: unknown;
}

function channel(tenantId: string): string {
  return `${CHANNEL_PREFIX}${tenantId}`;
}

@Injectable()
export class KanbanRealtimeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KanbanRealtimeService.name);
  private subscriber: Redis | null = null;
  // Um Set de Subjects por tenant. Multiplex em memoria: UMA conexao Redis
  // (PSUBSCRIBE) alimenta todos os clientes SSE de todos os tenants, roteados
  // por tenant no dispatch.
  private readonly listeners = new Map<
    string,
    Set<Subject<KanbanRealtimeEvent>>
  >();

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async onModuleInit(): Promise<void> {
    // Conexao dedicada: em modo subscribe o ioredis rejeita outros comandos,
    // entao NUNCA reusar o REDIS_CLIENT compartilhado (que publica e roda o
    // resto do app). duplicate() herda a config da URL.
    const subscriber = this.redis.duplicate();
    subscriber.on('pmessage', (_pattern, ch: string, message: string) => {
      this.dispatch(ch, message);
    });
    await subscriber.psubscribe(`${CHANNEL_PREFIX}*`);
    this.subscriber = subscriber;
  }

  async onModuleDestroy(): Promise<void> {
    for (const set of this.listeners.values()) {
      for (const subject of set) {
        subject.complete();
      }
    }
    this.listeners.clear();
    if (this.subscriber) {
      await this.subscriber.quit();
      this.subscriber = null;
    }
  }

  // Publica o evento efemero. Reusa o MESMO envelope ja montado para o bus
  // duravel — o tenant sai do envelope (nunca de argumento solto), igual ao
  // resto do modulo. publish() nao bloqueia, entao usa o cliente compartilhado.
  async emit(envelope: EventEnvelope<unknown>): Promise<void> {
    const event: KanbanRealtimeEvent = {
      type: envelope.type,
      eventId: envelope.eventId,
      payload: envelope.payload,
    };
    await this.redis.publish(channel(envelope.tenantId), JSON.stringify(event));
  }

  // Fluxo SSE de UM cliente, isolado por tenant: so recebe eventos publicados no
  // canal do seu tenant. Heartbeat (evento nomeado `ping`, ignorado pelo
  // onmessage do EventSource) mantem a conexao viva atraves de proxies.
  stream(tenantId: string): Observable<MessageEvent> {
    const subject = new Subject<KanbanRealtimeEvent>();
    this.register(tenantId, subject);

    const events = subject
      .asObservable()
      // Sem `type`: chega como evento `message` padrao, entao o onmessage do
      // EventSource pega tudo e le event.type de dentro do data.
      .pipe(map((event): MessageEvent => ({ data: event })));
    const heartbeat = interval(HEARTBEAT_MS).pipe(
      map((): MessageEvent => ({ type: 'ping', data: 'keepalive' })),
    );

    return merge(events, heartbeat).pipe(
      finalize(() => this.unregister(tenantId, subject)),
    );
  }

  private register(
    tenantId: string,
    subject: Subject<KanbanRealtimeEvent>,
  ): void {
    const set = this.listeners.get(tenantId) ?? new Set();
    set.add(subject);
    this.listeners.set(tenantId, set);
  }

  private unregister(
    tenantId: string,
    subject: Subject<KanbanRealtimeEvent>,
  ): void {
    const set = this.listeners.get(tenantId);
    if (!set) {
      return;
    }
    set.delete(subject);
    subject.complete();
    if (set.size === 0) {
      this.listeners.delete(tenantId);
    }
  }

  private dispatch(ch: string, message: string): void {
    if (!ch.startsWith(CHANNEL_PREFIX)) {
      return;
    }
    const tenantId = ch.slice(CHANNEL_PREFIX.length);
    const set = this.listeners.get(tenantId);
    if (!set || set.size === 0) {
      return;
    }
    let event: KanbanRealtimeEvent;
    try {
      event = JSON.parse(message) as KanbanRealtimeEvent;
    } catch (error) {
      this.logger.warn(
        `Mensagem de realtime invalida em ${ch}: ${String(error)}`,
      );
      return;
    }
    for (const subject of set) {
      subject.next(event);
    }
  }
}
