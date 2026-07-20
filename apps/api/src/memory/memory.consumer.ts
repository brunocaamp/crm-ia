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
  MEMORY_CAPTURE_TOPIC,
  MemoryService,
  type MemoryCapturePayload,
} from './memory.service';

// PRIMEIRO consumer do event bus do projeto. Captura de memoria e trabalho
// lento/caro (resume + embeda via LLM) — regra inviolavel: fora do request.
// O handler roda no consumer group 'memory-worker'; falha nao da ACK e o bus
// (redis-streams.bus.ts) redelivra via XAUTOCLAIM.
@Injectable()
export class MemoryConsumer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MemoryConsumer.name);
  private handle?: ConsumerHandle;

  constructor(
    @Inject(EVENT_BUS) private readonly eventBus: EventConsumer,
    private readonly memoryService: MemoryService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.handle = await this.eventBus.subscribe<MemoryCapturePayload>(
      MEMORY_CAPTURE_TOPIC,
      'memory-worker',
      async (envelope) => {
        await this.memoryService.captureFromEnvelope(
          envelope.tenantId,
          envelope.payload,
        );
      },
    );
    this.logger.log(`consumindo ${MEMORY_CAPTURE_TOPIC} (grupo memory-worker)`);
  }

  async onModuleDestroy(): Promise<void> {
    await this.handle?.stop();
  }
}
