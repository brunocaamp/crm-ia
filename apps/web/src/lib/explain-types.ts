// Contrato do "explicar este numero" (F2-T12): o que o BFF (`POST
// /ai/explain-metric`) recebe e devolve, mais a leitura do desfecho de um run.
//
// Sem `server-only` nem `use server`: a Server Action e o client component
// importam daqui (mesma regra de `chat-types.ts`/`dashboard-types.ts`).

/** Corpo do pedido — o recorte de UM painel do dashboard, nunca um form livre. */
export interface ExplainMetricRequest {
  metric: string;
  from: string;
  to: string;
  source: string;
  accountId?: string;
  projectId: string;
  filters: Record<string, string>;
  /** O que estava na tela. O agente confere com `compare_periods` (F2-T11). */
  currentValue?: number;
  previousValue?: number;
}

export interface ExplanationFactor {
  dimension: string;
  /** ID da entidade (campanha, tipo de acao...). Nomes nao sao ingeridos (FUP-3). */
  entity: string;
  direction: 'increase' | 'decrease';
  evidence: string;
}

export interface MetricExplanation {
  summary: string;
  factors: ExplanationFactor[];
  confidence: 'high' | 'medium' | 'low';
  sources: string[];
  /** Ressalvas da camada semantica (F2-T7), repetidas pelo agente sem editar. */
  caveats: string[];
}

/** Por que o run parou — `StopReason` do services/ai. */
export type AgentStopReason =
  | 'max_iterations'
  | 'timeout'
  | 'cost_cap'
  | 'parse_retries_exhausted'
  | 'gateway_error'
  | 'tools_unavailable';

/** Resposta do BFF (200 tambem quando um guardrail dispara). */
export interface ExplainMetricResponse {
  runId: string;
  status: 'completed' | 'failed';
  cached: boolean;
  reason: AgentStopReason | null;
  explanation: MetricExplanation | null;
}

/**
 * 🔴 Tres desfechos, nao dois. Guardrail que dispara (`failed`) NAO e erro de
 * sistema: o run rodou, respeitou o limite e parou — dizer "algo deu errado"
 * seria mentira, e esconder o motivo tiraria do usuario a unica informacao
 * acionavel (periodo grande demais, ferramenta fora do ar...).
 */
export type ExplainRunState =
  | { kind: 'ok'; explanation: MetricExplanation; cached: boolean }
  | { kind: 'failed'; reason: AgentStopReason | null }
  | { kind: 'error'; message: string };

const FAILURE_MESSAGES: Readonly<Record<AgentStopReason, string>> = {
  cost_cap:
    'A investigacao atingiu o teto de custo definido para uma explicacao. Tente um periodo menor.',
  timeout: 'A investigacao passou do tempo limite antes de concluir.',
  max_iterations: 'O agente chegou ao limite de passos de investigacao sem fechar uma resposta.',
  parse_retries_exhausted: 'O agente nao conseguiu montar a resposta no formato esperado.',
  gateway_error: 'O provedor de IA falhou durante a investigacao.',
  tools_unavailable: 'As ferramentas de metricas estao indisponiveis agora — nada foi consultado.',
};

export function explainFailureMessage(reason: AgentStopReason | null): string {
  return reason ? FAILURE_MESSAGES[reason] : 'A investigacao terminou sem uma explicacao.';
}

const CONFIDENCE_LABELS: Readonly<Record<MetricExplanation['confidence'], string>> = {
  high: 'Confianca alta',
  medium: 'Confianca media',
  low: 'Confianca baixa',
};

export function confidenceLabel(confidence: MetricExplanation['confidence']): string {
  return CONFIDENCE_LABELS[confidence];
}
