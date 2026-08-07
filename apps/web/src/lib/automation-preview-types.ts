// Contrato do sandbox de automacoes (F3-T7): o que `POST /automations/preview`
// e `POST /automations/:id/preview` devolvem, mais os rotulos em PT-BR.
//
// Sem `server-only` nem `use server`: a Server Action e o client component
// importam daqui (mesma regra de `explain-types.ts`/`automation-types.ts`).

import type { AutomationSpec } from './automation-types';

/** Onde a acao PARARIA, no vocabulario do ledger de acoes (F3-T6). */
export type ActionDisposition =
  | 'executed'
  | 'pending'
  | 'suggested'
  | 'unsupported';

export type HitlLevel = 'suggest' | 'approve' | 'autonomous';

export interface PreviewTriggerResult {
  scheduledAt: string;
  window: { from: string; to: string };
  observedValue: number | null;
  conditionMet: boolean;
  outcome: 'would_act' | 'skipped';
  /** Por que nao agiu (texto do executor real). `null` quando agiria. */
  reason: string | null;
  /** O texto que a pessoa receberia na notificacao. */
  summary: string;
  action: { type: string; disposition: ActionDisposition } | null;
}

export interface AutomationPreview {
  window: { from: string; to: string; days: number };
  trigger: {
    kind: 'cron' | 'event';
    expression: string | null;
    timezone: string | null;
    eventType: string | null;
    simulated: number;
    /** `null` = a cadencia estourou o teto e o total nao foi contado. */
    total: number | null;
    truncated: boolean;
  };
  timeline: PreviewTriggerResult[];
  summary: {
    triggers: number;
    conditionMet: number;
    actions: number;
    dispositions: Record<ActionDisposition, number>;
    skipped: Record<string, number>;
    estimatedCostUsd: number;
    costCapUsdPerRun: number;
  };
  policy: {
    actionType: string;
    risk: 'low' | 'high';
    level: HitlLevel;
    minApproverRole: string;
    clamped: boolean;
  };
  killSwitch: { stopped: boolean; reason: string | null };
  warnings: string[];
  caveats: string[];
}

/**
 * Tres desfechos, como no "explicar este numero" (F2-T12): `invalid` NAO e erro
 * de sistema (a spec e que nao fecha, e a lista de erros e o que ensina a
 * corrigir); so `error` e falha de transporte.
 */
export type PreviewState =
  | { status: 'ok'; preview: AutomationPreview }
  | { status: 'invalid'; errors: string[] }
  | { status: 'error'; message: string };

export type PreviewSpecAction = (
  spec: AutomationSpec,
  days?: number,
) => Promise<PreviewState>;
export type PreviewAutomationAction = (
  id: string,
  days?: number,
) => Promise<PreviewState>;

// --- Rotulos (interpretacao fica na UI, nao no backend) --------------------

const DISPOSITION_LABELS: Readonly<Record<ActionDisposition, string>> = {
  executed: 'teria executado na hora',
  pending: 'teria ficado esperando aprovacao',
  suggested: 'teria virado sugestao (nunca executa)',
  unsupported: 'nao seria executada (tipo de acao ainda sem suporte)',
};

export function dispositionLabel(disposition: ActionDisposition): string {
  return DISPOSITION_LABELS[disposition];
}

/**
 * Frase do que a automacao teria feito no periodo. Deriva do resumo que a API
 * devolveu — nunca de um texto gerado.
 */
export function describePreviewSummary(preview: AutomationPreview): string {
  const { triggers, conditionMet, actions } = preview.summary;
  if (triggers === 0) {
    return 'O agendamento nao teria disparado nenhuma vez neste periodo.';
  }
  const disparos = `${triggers} ${triggers === 1 ? 'disparo simulado' : 'disparos simulados'}`;
  if (conditionMet === 0) {
    return `${disparos} · a condicao nao teria batido nenhuma vez.`;
  }
  const vezes = conditionMet === 1 ? 'uma vez' : `${conditionMet} vezes`;
  const acoes = `${actions} ${actions === 1 ? 'acao' : 'acoes'}`;
  return `${disparos} · a condicao teria batido ${vezes} · ${acoes}.`;
}

/** Numero como o usuario le em pt-BR. Ausencia NUNCA vira zero. */
export function formatObserved(value: number | null): string {
  return value === null
    ? 'sem dado'
    : new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 2 }).format(value);
}

export function formatPreviewDay(iso: string): string {
  return new Intl.DateTimeFormat('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  }).format(new Date(iso));
}
