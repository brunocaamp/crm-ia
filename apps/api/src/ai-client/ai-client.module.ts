import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { MetricsModule } from '../metrics/metrics.module';
import { AiBffController } from './ai-bff.controller';
import { AiChatClientService } from './ai-chat-client.service';
import { AiClientService } from './ai-client.service';

// MetricsModule entra por causa do ProjectScopeService (F2-T12): o proxy de
// explicacao resolve o projeto pelo mesmo caminho da camada semantica. Sem
// ciclo — `metrics` nao conhece `ai-client`.
@Module({
  imports: [
    MetricsModule,
    // ⚠️ timeout de 5s serve aos proxies read-only (F1-T7). A chamada do agente
    // (F2-T12) passa o seu proprio, bem maior — ver `explainTimeoutMs`.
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
