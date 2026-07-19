import { Module } from '@nestjs/common';
import { AiClientModule } from '../ai-client/ai-client.module';
import { DbModule } from '../db/db.module';
import { ConversationsController } from './conversations.controller';
import { ConversationsService } from './conversations.service';

// TenantContextService vem do ContextModule (@Global).
@Module({
  imports: [DbModule, AiClientModule],
  controllers: [ConversationsController],
  providers: [ConversationsService],
})
export class ConversationsModule {}
