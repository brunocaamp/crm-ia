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
import { AutomationRunnerService } from './automation-runner.service';
import {
  AUTOMATION_RUN_REQUESTED_TOPIC,
  type AutomationRunRequestedPayload,
} from './automation.events';

export const AUTOMATION_RUN_GROUP = 'automation-worker';

// Worker de execução de automações (F3-T5), 3º consumer do bus (memória F1-T3,
// ETL F2-T2). O `tenantId` vem do ENVELOPE (nunca do payload) e desce explícito
// até o runner.
//
// 🔴 É AQUI que a execução sobrevive a um reinício: a mensagem fica pendente no
// Redis Streams até o handler concluir com sucesso, e o processo que subir
// depois a recebe pelo XAUTOCLAIM. O run já existe no Postgres com o checkpoint,
// então retomar é continuar — não recomeçar.
@Injectable()
export class AutomationRunConsumer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AutomationRunConsumer.name);
  private handle?: ConsumerHandle;

  constructor(
    @Inject(EVENT_BUS) private readonly eventBus: EventConsumer,
    private readonly runner: AutomationRunnerService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.handle = await this.eventBus.subscribe<AutomationRunRequestedPayload>(
      AUTOMATION_RUN_REQUESTED_TOPIC,
      AUTOMATION_RUN_GROUP,
      async (envelope) => {
        await this.runner.run(envelope.tenantId, envelope.payload.runId);
      },
    );
    this.logger.log(
      `consumindo ${AUTOMATION_RUN_REQUESTED_TOPIC} (grupo ${AUTOMATION_RUN_GROUP})`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.handle?.stop();
  }
}
