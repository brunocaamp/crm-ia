import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { EventEnvelope } from '@crm-ia/shared';
import {
  EVENT_BUS,
  type ConsumerHandle,
  type EventConsumer,
} from '../bus/event-bus.interface';
import { CONNECTION_BROKEN_TOPIC } from '../data-sources/data-source-refresh.service';
import {
  METRICS_INGESTED_TOPIC,
  type MetricsIngestedPayload,
} from '../etl/etl-runner.service';
import { AutomationLookupService } from './automation-lookup.service';
import { AutomationSchedulerService } from './automation-scheduler.service';
import type { AutomationSpec } from './spec/automation-spec';

export const AUTOMATION_TRIGGER_GROUP = 'automation-trigger';

// Gatilho por EVENTO (F3-T5): a outra metade do "quando". Assina exatamente os
// tópicos da allowlist da F3-T3 (`AUTOMATION_EVENT_TYPES`) — a spec não pode
// pedir um tópico arbitrário, então não há como uma automação se inscrever em
// algo que não passou por revisão.
//
// Não executa nada: enfileira um run por automação interessada e o worker
// executa (regra inviolável nº1). O `eventId` vira a chave de idempotência, de
// modo que o redelivery do MESMO evento não gera um segundo run.
@Injectable()
export class AutomationTriggerConsumer
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(AutomationTriggerConsumer.name);
  private readonly handles: ConsumerHandle[] = [];

  constructor(
    @Inject(EVENT_BUS) private readonly eventBus: EventConsumer,
    private readonly scheduler: AutomationSchedulerService,
    private readonly lookup: AutomationLookupService,
  ) {}

  async onModuleInit(): Promise<void> {
    for (const topic of [METRICS_INGESTED_TOPIC, CONNECTION_BROKEN_TOPIC]) {
      const handle = await this.eventBus.subscribe<Record<string, unknown>>(
        topic,
        AUTOMATION_TRIGGER_GROUP,
        async (envelope) => {
          await this.handle(topic, envelope);
        },
      );
      this.handles.push(handle);
    }
    this.logger.log(
      `gatilhos por evento ativos (grupo ${AUTOMATION_TRIGGER_GROUP})`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all(this.handles.map((handle) => handle.stop()));
  }

  // Público para os testes chamarem direto com um envelope controlado (mesmo
  // padrão do `runDue` do scheduler) — assinar o bus de verdade só acrescentaria
  // não-determinismo ao que este método faz.
  async handle(
    eventType: string,
    envelope: EventEnvelope<Record<string, unknown>>,
  ): Promise<void> {
    const tenantId = envelope.tenantId;
    const candidates = await this.lookup.activeByEventType(tenantId, eventType);
    if (candidates.length === 0) {
      return;
    }

    const source =
      eventType === METRICS_INGESTED_TOPIC
        ? (envelope.payload as unknown as MetricsIngestedPayload).source
        : null;

    for (const automation of candidates) {
      const spec = automation.spec as AutomationSpec;
      // "Novos dados chegaram" só interessa a quem observa AQUELA fonte —
      // senão uma automação de Meta Ads reavaliaria toda vez que o Search
      // Console ingerisse, gastando execução do teto do tenant à toa.
      if (source !== null && spec.source !== source) {
        continue;
      }
      const result = await this.scheduler.enqueueAndPublish(tenantId, {
        automationId: automation.id,
        automationVersion: automation.version,
        spec,
        triggerKind: 'event',
        // Idempotência pelo evento: redelivery do mesmo `eventId` reusa o run.
        dedupeKey: `event:${envelope.eventId}`,
        scheduledAt: new Date(envelope.occurredAt),
      });
      if (!result.published) {
        this.logger.log(
          `automacao ${automation.id} nao enfileirada por ${eventType}: ${result.reason ?? 'sem motivo'}`,
        );
      }
    }
  }
}
