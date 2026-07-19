import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { AiClientService } from './ai-client.service';

@Module({
  imports: [
    HttpModule.register({
      baseURL: process.env.AI_SERVICE_URL ?? 'http://localhost:8000',
      timeout: 5000,
    }),
  ],
  providers: [AiClientService],
  exports: [AiClientService],
})
export class AiClientModule {}
