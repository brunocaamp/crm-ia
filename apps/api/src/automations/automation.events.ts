// Tópicos de evento do módulo de automações (F3-T3). Toda mudança de estado
// publica no event bus — o seam que a execução (F3-T5) vai consumir (ex.: uma
// automação ativada passa a ser agendada). Convenção de 3 partes
// `modulo.entidade.acao`. topic -> stream `events:{topic}` (ver apps/api/src/bus).
// Payload carrega só ids + status; tenant_id viaja no envelope (OutboundContext).

export const AUTOMATION_CREATED_TOPIC = 'automation.created';
export const AUTOMATION_UPDATED_TOPIC = 'automation.updated';
export const AUTOMATION_STATUS_CHANGED_TOPIC = 'automation.status_changed';
export const AUTOMATION_DELETED_TOPIC = 'automation.deleted';

export interface AutomationEventPayload {
  automationId: string;
}

// `updated` carrega a nova versão (o consumidor sabe que a definição mudou sem
// re-consultar). `status_changed` carrega o status novo (a F3-T5 liga/desliga o
// agendamento a partir disso).
export interface AutomationUpdatedEventPayload extends AutomationEventPayload {
  version: number;
}

export interface AutomationStatusChangedEventPayload extends AutomationEventPayload {
  status: 'draft' | 'active' | 'paused';
}

// --- Execução (F3-T5) ------------------------------------------------------

// Trabalho a executar. Publicado pelo scheduler (cron), pelo consumidor de
// gatilhos (evento) e pelo disparo manual; consumido pelo worker de execução.
// O `runId` já existe no Postgres quando este evento sai — é o que faz a
// execução sobreviver a um reinício.
export const AUTOMATION_RUN_REQUESTED_TOPIC = 'automation.run.requested';

export interface AutomationRunRequestedPayload {
  automationId: string;
  runId: string;
}

// 🔒 SEAM da F3-T6: a condição bateu e a ação DEVE acontecer. Este card publica;
// quem entrega (e-mail/Slack/webhook/card) é a F3-T6, sob revisão humana.
export const AUTOMATION_ACTION_REQUESTED_TOPIC = 'automation.action.requested';

export interface AutomationActionRequestedPayload {
  automationId: string;
  runId: string;
  actionType: string;
  channels: readonly string[];
}
