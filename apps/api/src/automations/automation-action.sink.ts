import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { EventEnvelope } from '@crm-ia/shared';
import { EVENT_BUS, type EventPublisher } from '../bus/event-bus.interface';
import {
  AUTOMATION_ACTION_REQUESTED_TOPIC,
  type AutomationActionRequestedPayload,
} from './automation.events';
import type { RunBudget } from './runtime/guardrails';
import type { AutomationSpec } from './spec/automation-spec';

export const AUTOMATION_ACTION_SINK = 'AUTOMATION_ACTION_SINK';

export interface AutomationActionRequest {
  tenantId: string;
  automationId: string;
  runId: string;
  spec: AutomationSpec;
  observedValue: number | null;
  window: { from: string; to: string };
  // Texto DETERMINÍSTICO do que aconteceu (describeAutomationOutcome). Nunca
  // vem de modelo — mesmo motivo do resumo de confirmação da F3-T4.
  summary: string;
}

export interface AutomationActionOutcome {
  // `false` = a intenção foi registrada mas nada saiu para fora (é o caso do
  // sink desta fase). Fica explícito no log e no run.
  delivered: boolean;
  detail: string;
  costUsd: number;
}

export interface AutomationActionSink {
  dispatch(
    request: AutomationActionRequest,
    budget: RunBudget,
  ): Promise<AutomationActionOutcome>;
}

// 🔒 SEAM da F3-T6 — e o ponto que o CLAUDE.md manda parar para revisão humana
// ("o sink de ações do sandbox de automações").
//
// Esta implementação NÃO produz efeito colateral externo: nenhum e-mail, nenhum
// Slack, nenhuma chamada de webhook, nenhum card criado. Ela publica
// `automation.action.requested` no bus e para por aí — o consumidor que de fato
// entrega é a F3-T6, sob revisão. A automação ativada por um gestor é a "regra
// pré-aprovada" que autoriza a entrega; o que este card entrega é todo o
// caminho ATÉ a ação, com o disparo auditável no ledger.
//
// O `budget` viaja para cá porque é aqui que o custo entra quando a F3-T6
// ligar uma ação que chama o serviço de IA. Esta implementação cobra 0.
@Injectable()
export class EventAutomationActionSink implements AutomationActionSink {
  private readonly logger = new Logger(EventAutomationActionSink.name);

  constructor(@Inject(EVENT_BUS) private readonly eventBus: EventPublisher) {}

  // O `budget` do contrato não é usado por esta implementação (custo zero); a
  // F3-T6 vai recebê-lo e cobrar nele.
  async dispatch(
    request: AutomationActionRequest,
  ): Promise<AutomationActionOutcome> {
    const payload: AutomationActionRequestedPayload = {
      automationId: request.automationId,
      runId: request.runId,
      actionType: request.spec.action.type,
      channels: request.spec.channels,
    };
    // Payload só com ids + tipo (convenção do projeto): quem entregar lê o run,
    // que já carrega spec, número observado e janela.
    const envelope: EventEnvelope<AutomationActionRequestedPayload> = {
      eventId: randomUUID(),
      type: AUTOMATION_ACTION_REQUESTED_TOPIC,
      tenantId: request.tenantId,
      occurredAt: new Date().toISOString(),
      payload,
    };
    await this.eventBus.publish(AUTOMATION_ACTION_REQUESTED_TOPIC, envelope);
    this.logger.log(
      `acao ${request.spec.action.type} solicitada (run ${request.runId}): ${request.summary}`,
    );
    return {
      delivered: false,
      detail: 'acao publicada no bus; entrega real e a F3-T6',
      costUsd: 0,
    };
  }
}
