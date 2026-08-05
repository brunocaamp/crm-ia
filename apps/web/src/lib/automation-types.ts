// Contrato do parser NL -> spec de automacao (F3-T4): o que a Server Action
// devolve ao componente. Espelha o desfecho do BFF (`POST /automations/parse`),
// mais o caso `error` de transporte que so existe no lado web.
//
// Sem `server-only` nem `use server`: a Server Action e o client component
// importam daqui (mesma regra de explain-types.ts).

/** Por que o run do parser parou — StopReason do services/ai (F1-T4). */
export type AgentStopReason =
  | 'max_iterations'
  | 'timeout'
  | 'cost_cap'
  | 'parse_retries_exhausted'
  | 'gateway_error'
  | 'tools_unavailable';

// A spec e OPACA para o cliente: veio JA validada do BFF (F3-T3) e so e
// round-tripada de volta ao `POST /automations` na confirmacao. O que o humano
// le e o `summary`, nunca os campos da spec.
export type AutomationSpec = Record<string, unknown>;

/**
 * 🔴 Cinco desfechos. A confirmacao humana pende sobre o `parsed`: nada e criado
 * nem ativado ate o usuario ler o `summary` e confirmar. `needs_clarification` e
 * `invalid` NAO sao erro de sistema (o parser rodou); `failed` e guardrail; so
 * `error` e falha de transporte.
 */
export type AutomationParseState =
  | {
      status: 'parsed';
      spec: AutomationSpec;
      summary: string;
      suggestedName: string | null;
      cached: boolean;
    }
  | { status: 'needs_clarification'; question: string; cached: boolean }
  | { status: 'invalid'; errors: string[] }
  | { status: 'failed'; reason: AgentStopReason | null }
  | { status: 'error'; message: string };

const FAILURE_MESSAGES: Readonly<Record<AgentStopReason, string>> = {
  cost_cap: 'A traducao atingiu o teto de custo. Tente uma frase mais curta e direta.',
  timeout: 'A traducao passou do tempo limite antes de concluir.',
  max_iterations: 'O parser nao conseguiu fechar uma automacao a partir da frase.',
  parse_retries_exhausted: 'O parser nao montou a automacao no formato esperado. Reformule a frase.',
  gateway_error: 'O provedor de IA falhou durante a traducao.',
  tools_unavailable: 'O servico de IA esta indisponivel agora.',
};

export function parseFailureMessage(reason: AgentStopReason | null): string {
  return reason ? FAILURE_MESSAGES[reason] : 'A traducao terminou sem uma automacao.';
}

// --- Contratos de criar/ativar (compartilhados entre a Server Action e a UI) --

export interface CreatedAutomation {
  id: string;
  name: string;
  status: 'draft' | 'active' | 'paused';
}

export type CreateResult =
  | { ok: true; automation: CreatedAutomation }
  | { ok: false; message: string };

// Assinaturas das Server Actions, para o client component recebe-las como props
// (injetaveis nos testes) sem importar o modulo 'use server' (que puxa
// server-only e quebra o vitest).
export type ParseAction = (utterance: string) => Promise<AutomationParseState>;
export type CreateAction = (input: {
  name: string;
  spec: AutomationSpec;
}) => Promise<CreateResult>;
export type ActivateAction = (id: string) => Promise<CreateResult>;
