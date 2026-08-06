import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  EVENT_BUS,
  type ConsumerHandle,
  type EventConsumer,
} from '../bus/event-bus.interface';
import { AutomationLookupService } from './automation-lookup.service';
import { AutomationSchedulerService } from './automation-scheduler.service';
import {
  AUTOMATION_DELETED_TOPIC,
  AUTOMATION_STATUS_CHANGED_TOPIC,
  AUTOMATION_UPDATED_TOPIC,
  type AutomationEventPayload,
} from './automation.events';
import type { AutomationSpec } from './spec/automation-spec';

export const AUTOMATION_LIFECYCLE_GROUP = 'automation-scheduler';

// Liga o ciclo de vida (F3-T3) ao agendamento (F3-T5): ativar uma automação a
// coloca no ZSET, pausar/apagar a tira, editar reprograma o próximo disparo.
//
// Via EVENTO e não chamada direta do `AutomationsService` de propósito: o
// agendamento é consequência do estado, não parte da transação de negócio — e
// assim continua funcionando com o serviço rodando em várias réplicas (a regra
// event-driven nº1 do CLAUDE.md).
//
// O handler é idempotente: `enroll` é um ZADD (recalcula o score) e `unenroll`
// um ZREM. Redelivery não faz estrago.
@Injectable()
export class AutomationLifecycleConsumer
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(AutomationLifecycleConsumer.name);
  private readonly handles: ConsumerHandle[] = [];

  constructor(
    @Inject(EVENT_BUS) private readonly eventBus: EventConsumer,
    private readonly scheduler: AutomationSchedulerService,
    private readonly lookup: AutomationLookupService,
  ) {}

  async onModuleInit(): Promise<void> {
    for (const topic of [
      AUTOMATION_STATUS_CHANGED_TOPIC,
      AUTOMATION_UPDATED_TOPIC,
      AUTOMATION_DELETED_TOPIC,
    ]) {
      const handle = await this.eventBus.subscribe<AutomationEventPayload>(
        topic,
        AUTOMATION_LIFECYCLE_GROUP,
        async (envelope) => {
          await this.sync(
            envelope.tenantId,
            envelope.payload.automationId,
            topic,
          );
        },
      );
      this.handles.push(handle);
    }
    this.logger.log(
      `agendamento sincronizado por evento (grupo ${AUTOMATION_LIFECYCLE_GROUP})`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all(this.handles.map((handle) => handle.stop()));
  }

  private async sync(
    tenantId: string,
    automationId: string,
    topic: string,
  ): Promise<void> {
    if (topic === AUTOMATION_DELETED_TOPIC) {
      await this.scheduler.unenroll(tenantId, automationId);
      return;
    }

    // Relê o estado atual em vez de confiar no payload: entre publicar e
    // consumir a automação pode ter mudado de novo, e o ZSET tem de refletir o
    // que vale AGORA.
    const automation = await this.lookup.findActive(tenantId, automationId);
    if (!automation) {
      await this.scheduler.unenroll(tenantId, automationId);
      return;
    }
    const next = await this.scheduler.enroll(
      tenantId,
      automationId,
      automation.spec as AutomationSpec,
    );
    this.logger.log(
      next
        ? `automacao ${automationId} agendada para ${next.toISOString()}`
        : `automacao ${automationId} ativa sem agendamento por cron (gatilho por evento)`,
    );
  }
}
