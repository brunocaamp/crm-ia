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
import { AutomationActionExecutor } from './automation-action.executor';
import {
  AUTOMATION_ACTION_REQUESTED_TOPIC,
  type AutomationActionRequestedPayload,
} from './automation.events';

export const AUTOMATION_ACTION_GROUP = 'automation-action-worker';

// Consumidor do seam que a F3-T5 deixou aberto (F3-T6). O sink daquele card
// continua igual — publica `automation.action.requested` e para; o que muda é
// que agora existe quem escute.
//
// Grupo PRÓPRIO (separado do `automation-worker` que executa as condições): a
// avaliação e o efeito colateral têm ritmos e riscos diferentes, e um erro na
// entrega da ação não pode travar a fila de avaliação.
//
// O `tenantId` vem do ENVELOPE (nunca do payload) e desce explícito.
@Injectable()
export class AutomationActionConsumer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AutomationActionConsumer.name);
  private handle?: ConsumerHandle;

  constructor(
    @Inject(EVENT_BUS) private readonly eventBus: EventConsumer,
    private readonly executor: AutomationActionExecutor,
  ) {}

  async onModuleInit(): Promise<void> {
    this.handle =
      await this.eventBus.subscribe<AutomationActionRequestedPayload>(
        AUTOMATION_ACTION_REQUESTED_TOPIC,
        AUTOMATION_ACTION_GROUP,
        async (envelope) => {
          await this.executor.handleRequest(
            envelope.tenantId,
            envelope.payload.runId,
          );
        },
      );
    this.logger.log(
      `consumindo ${AUTOMATION_ACTION_REQUESTED_TOPIC} (grupo ${AUTOMATION_ACTION_GROUP})`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.handle?.stop();
  }
}
