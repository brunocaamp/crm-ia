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
import {
  ETL_JOB_REQUESTED_TOPIC,
  type EtlJobRequestedPayload,
} from './etl-scheduler.service';
import { EtlRunnerService } from './etl-runner.service';

export const ETL_CONSUMER_GROUP = 'etl-worker';

// Worker do framework de ETL (F2-T2), 2º consumer do bus (o 1º foi o de
// memoria, F1-T3). Ingestao e trabalho lento e sujeito a rate-limit externo —
// jamais no request. O `tenantId` vem do ENVELOPE (nunca do payload) e desce
// explicito ate o runner/sink.
//
// Falha do handler => sem ACK => redelivery via XAUTOCLAIM. O corte por
// `attempts` no runner e o que evita o poison loop.
@Injectable()
export class EtlConsumer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EtlConsumer.name);
  private handle?: ConsumerHandle;

  constructor(
    @Inject(EVENT_BUS) private readonly eventBus: EventConsumer,
    private readonly runner: EtlRunnerService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.handle = await this.eventBus.subscribe<EtlJobRequestedPayload>(
      ETL_JOB_REQUESTED_TOPIC,
      ETL_CONSUMER_GROUP,
      async (envelope) => {
        await this.runner.run(envelope.tenantId, envelope.payload.jobId);
      },
    );
    this.logger.log(
      `consumindo ${ETL_JOB_REQUESTED_TOPIC} (grupo ${ETL_CONSUMER_GROUP})`,
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.handle?.stop();
  }
}
