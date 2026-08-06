import type { AutomationSpec } from '../spec/automation-spec';

// Contrato de UMA ação executável (F3-T6). Handler novo = uma classe + uma
// entrada no registro — mesmo desenho do `SourceAdapter`/`AdapterRegistry` do
// ETL: quem implementa a ação não sabe nada de HITL, aprovação ou auditoria.
//
// 🔒 O handler só é chamado DEPOIS que a política autorizou. Ele não decide se
// pode; ele faz.

export interface ActionContext {
  tenantId: string;
  automationId: string;
  automationName: string;
  runId: string;
  actionId: string;
  spec: AutomationSpec;
  observedValue: number | null;
  // Frase determinística do que aconteceu (`describeAutomationOutcome`, F3-T5).
  summary: string;
  // 🔴 Dois papéis DIFERENTES, e confundi-los manda o alerta para a pessoa
  // errada:
  //   owner = quem criou a automação, ou seja, quem quis ser avisado;
  //   actor = quem assina ESTA execução (o dono, se autônoma; o aprovador, se
  //           aprovada) e cujo principal é usado ao tocar em dados de negócio.
  ownerUserId: string | null;
  actorUserId: string | null;
}

// O que ficou registrado na auditoria. `detail` é para humano; os campos extras
// dependem do handler (ids criados, canais entregues).
export interface ActionResult {
  detail: string;
  [key: string]: unknown;
}

export interface ActionHandler {
  readonly actionType: string;
  execute(context: ActionContext): Promise<ActionResult>;
}

// Erro de negócio de uma ação (board inexistente, canal sem destinatário).
// Vira `failed` com motivo na trilha — nunca 500, nunca corpo cru de terceiro.
export class ActionExecutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ActionExecutionError';
  }
}
