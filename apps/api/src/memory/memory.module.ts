import { Module } from '@nestjs/common';
import { AiClientModule } from '../ai-client/ai-client.module';
import { BusModule } from '../bus/bus.module';
import { DbModule } from '../db/db.module';
import { MemoryConsumer } from './memory.consumer';
import { MemoryController } from './memory.controller';
import { MemoryService } from './memory.service';

// TenantContextService vem do ContextModule (@Global). Exporta MemoryService
// para o ConversationsModule enganchar retrieval + gate de consentimento.
@Module({
  imports: [DbModule, AiClientModule, BusModule],
  controllers: [MemoryController],
  providers: [MemoryService, MemoryConsumer],
  exports: [MemoryService],
})
export class MemoryModule {}
