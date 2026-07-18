import type { EventEnvelope } from '@crm-ia/shared';

export const EVENT_BUS = 'EVENT_BUS';

export type EventHandler<T = unknown> = (
  envelope: EventEnvelope<T>,
) => Promise<void>;

export interface ConsumerHandle {
  stop(): Promise<void>;
}

// Publisher/consumer transport-agnostic. Trocar por Kafka/NATS = uma nova
// classe implementando esta interface + trocar o binding em bus.module.ts —
// nenhuma chamada de codigo (ProjectsService, etc.) muda.
export interface EventPublisher {
  publish<T>(topic: string, envelope: EventEnvelope<T>): Promise<void>;
}

export interface EventConsumer {
  // groupName: consumer group (conceito tambem existente em Kafka/NATS
  // JetStream). Cada subscribe() abre sua propria conexao de consumo.
  subscribe<T>(
    topic: string,
    groupName: string,
    handler: EventHandler<T>,
  ): Promise<ConsumerHandle>;
}

export type EventBus = EventPublisher & EventConsumer;
