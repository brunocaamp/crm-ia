import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { AiBffController } from './ai-bff.controller';
import { AiChatClientService } from './ai-chat-client.service';
import { AiClientService } from './ai-client.service';

@Module({
  imports: [
    HttpModule.register({
      baseURL: process.env.AI_SERVICE_URL ?? 'http://localhost:8000',
      timeout: 5000,
    }),
  ],
  controllers: [AiBffController],
  providers: [AiClientService, AiChatClientService],
  exports: [AiClientService, AiChatClientService],
})
export class AiClientModule {}
