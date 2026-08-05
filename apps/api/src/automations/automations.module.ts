import { Module } from '@nestjs/common';
import { AiClientModule } from '../ai-client/ai-client.module';
import { BusModule } from '../bus/bus.module';
import { DbModule } from '../db/db.module';
import { AutomationParseService } from './automation-parse.service';
import { AutomationsController } from './automations.controller';
import { AutomationsService } from './automations.service';

// Motor de automações — schema declarativo + validação + versionamento (F3-T3)
// + parser de linguagem natural (F3-T4, via AiClientModule -> agente do
// services/ai). TenantContextService/OutboundContextService vêm do ContextModule
// (@Global). Execução (F3-T5) é módulo futuro.
@Module({
  imports: [DbModule, BusModule, AiClientModule],
  controllers: [AutomationsController],
  providers: [AutomationsService, AutomationParseService],
})
export class AutomationsModule {}
