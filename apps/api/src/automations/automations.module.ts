import { Module } from '@nestjs/common';
import { AiClientModule } from '../ai-client/ai-client.module';
import { BusModule } from '../bus/bus.module';
import { DbModule } from '../db/db.module';
import { MetricsModule } from '../metrics/metrics.module';
import { RedisModule } from '../redis/redis.module';
import {
  AUTOMATION_ACTION_SINK,
  EventAutomationActionSink,
} from './automation-action.sink';
import { AutomationLifecycleConsumer } from './automation-lifecycle.consumer';
import { AutomationLookupService } from './automation-lookup.service';
import { AutomationParseService } from './automation-parse.service';
import { AutomationRunConsumer } from './automation-run.consumer';
import { AutomationRunnerService } from './automation-runner.service';
import { AutomationRunsService } from './automation-runs.service';
import { AutomationSchedulerService } from './automation-scheduler.service';
import { AutomationTriggerConsumer } from './automation-trigger.consumer';
import { AutomationsController } from './automations.controller';
import { AutomationsService } from './automations.service';
import { AutomationKillSwitchService } from './kill-switch.service';

// Motor de automações — schema declarativo + validação + versionamento (F3-T3),
// parser de linguagem natural (F3-T4, via AiClientModule -> agente do
// services/ai) e execução (F3-T5: scheduler durável + executor + guardrails).
// TenantContextService/OutboundContextService vêm do ContextModule (@Global).
//
// O `MetricsModule` entra porque o executor lê a métrica pela camada semântica
// IN-PROCESS — a mesma que a tela e a tool MCP usam, nunca um segundo caminho
// até o número. O sink de ação é injetado por TOKEN: a entrega de verdade é a
// F3-T6 e troca esta implementação sem tocar no executor.
@Module({
  imports: [DbModule, BusModule, RedisModule, MetricsModule, AiClientModule],
  controllers: [AutomationsController],
  providers: [
    AutomationsService,
    AutomationParseService,
    AutomationLookupService,
    AutomationRunsService,
    AutomationKillSwitchService,
    AutomationSchedulerService,
    AutomationRunnerService,
    { provide: AUTOMATION_ACTION_SINK, useClass: EventAutomationActionSink },
    AutomationLifecycleConsumer,
    AutomationTriggerConsumer,
    AutomationRunConsumer,
  ],
})
export class AutomationsModule {}
