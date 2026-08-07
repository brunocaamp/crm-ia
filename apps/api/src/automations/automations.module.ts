import { Module } from '@nestjs/common';
import { AiClientModule } from '../ai-client/ai-client.module';
import { BusModule } from '../bus/bus.module';
import { DbModule } from '../db/db.module';
import { KanbanModule } from '../kanban/kanban.module';
import { MetricsModule } from '../metrics/metrics.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { RedisModule } from '../redis/redis.module';
import { ActionPolicyService } from './action-policy.service';
import { CreateTaskActionHandler } from './actions/create-task.handler';
import { NotifyActionHandler } from './actions/notify.handler';
import { AutomationActionConsumer } from './automation-action.consumer';
import { AutomationActionExecutor } from './automation-action.executor';
import {
  AUTOMATION_ACTION_SINK,
  EventAutomationActionSink,
} from './automation-action.sink';
import { AutomationActionsService } from './automation-actions.service';
import { AutomationLifecycleConsumer } from './automation-lifecycle.consumer';
import { AutomationRecipientsService } from './automation-recipients.service';
import { AutomationLookupService } from './automation-lookup.service';
import { AutomationParseService } from './automation-parse.service';
import { AutomationPreviewService } from './automation-preview.service';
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
// até o número.
//
// F3-T6: o sink continua publicando o evento (seam intocado) e o
// `AutomationActionConsumer` é quem agora o consome, aplica o HITL e chama os
// handlers. `KanbanModule` entra para REUSAR `CardsService`/`ColumnsService`
// (nunca escrever card à mão) e `NotificationsModule` para in-app + e-mail.
@Module({
  imports: [
    DbModule,
    BusModule,
    RedisModule,
    MetricsModule,
    AiClientModule,
    KanbanModule,
    NotificationsModule,
  ],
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
    // Ações + human-in-the-loop (F3-T6).
    AutomationActionsService,
    ActionPolicyService,
    AutomationRecipientsService,
    NotifyActionHandler,
    CreateTaskActionHandler,
    AutomationActionExecutor,
    AutomationActionConsumer,
    // Sandbox/preview (F3-T7). 🔒 O `PreviewActionSink` NÃO entra na lista de
    // providers de propósito: ele é instanciado por preview dentro do serviço,
    // e o token AUTOMATION_ACTION_SINK continua respondendo com o sink real —
    // assim nem um run recebe o recorder (que o silenciaria) nem um preview
    // recebe o sink de verdade.
    AutomationPreviewService,
  ],
})
export class AutomationsModule {}
