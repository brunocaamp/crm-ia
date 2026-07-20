import { Module } from '@nestjs/common';
import { AiClientModule } from '../ai-client/ai-client.module';
import { BusModule } from '../bus/bus.module';
import { DbModule } from '../db/db.module';
import { MemoryModule } from '../memory/memory.module';
import { ConversationsController } from './conversations.controller';
import { ConversationsService } from './conversations.service';

// TenantContextService/OutboundContextService vem do ContextModule (@Global).
// MemoryModule = retrieval + gate de consentimento; BusModule = publish do
// evento de captura (F1-T3).
@Module({
  imports: [DbModule, AiClientModule, MemoryModule, BusModule],
  controllers: [ConversationsController],
  providers: [ConversationsService],
})
export class ConversationsModule {}
