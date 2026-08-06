import type { ConditionOperator } from '../spec/automation-spec';

// Avaliacao da condicao de uma automacao (F3-T5). PURO: recebe o numero que a
// camada semantica devolveu e o limiar da spec, e diz se a acao deve disparar.

export interface ConditionOutcome {
  met: boolean;
  // Por que nao disparou, quando o motivo nao e simplesmente "nao passou do
  // limiar". Vai para o run (`skip_reason`) — nunca fica so no log.
  reason: string | null;
}

// Metricas sao double precision; `eq`/`neq` exatos em ponto flutuante mentiriam
// (0.1+0.2 !== 0.3). Tolerancia relativa pequena o bastante para nao mascarar
// diferenca de negocio.
const EPSILON = 1e-9;

function nearlyEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= EPSILON * Math.max(1, Math.abs(a), Math.abs(b));
}

/**
 * Compara o valor observado com o limiar.
 *
 * 🔴 `value === null` = NAO HA DADO na janela (a fonte nao ingeriu, o projeto
 * nao tem vinculo, a conta nao teve atividade). Ausencia nunca vira zero: um
 * "CPL abaixo de 50" nao pode disparar como sucesso porque nao ha CPL nenhum —
 * seria alarme falso, ou pior, silencio de um alarme legitimo.
 */
export function evaluateCondition(
  operator: ConditionOperator,
  value: number | null,
  threshold: number,
): ConditionOutcome {
  if (value === null || !Number.isFinite(value)) {
    return {
      met: false,
      reason: 'sem dado na janela avaliada (ausencia nao e zero)',
    };
  }

  switch (operator) {
    case 'gt':
      return { met: value > threshold, reason: null };
    case 'gte':
      return { met: value >= threshold, reason: null };
    case 'lt':
      return { met: value < threshold, reason: null };
    case 'lte':
      return { met: value <= threshold, reason: null };
    case 'eq':
      return { met: nearlyEqual(value, threshold), reason: null };
    case 'neq':
      return { met: !nearlyEqual(value, threshold), reason: null };
  }
}
