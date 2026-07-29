// Formatacao de metrica (F2-T9). Modulo PURO — a unidade vem do catalogo
// (`ResolvedMetric.unit`), nunca de um `if (metric === 'spend')` espalhado pela
// tela: metrica nova ganha formatacao de graca.

import type { MetricUnit } from './dashboard-types';

const LOCALE = 'pt-BR';

const DECIMAL = new Intl.NumberFormat(LOCALE, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const INTEGER = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 0 });
const RANK = new Intl.NumberFormat(LOCALE, {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

/** Placeholder de ausencia. `null` NUNCA vira 0: sao coisas diferentes. */
export const EMPTY_VALUE = '—';

/**
 * ⚠️ `currency` sai SEM simbolo de moeda, de proposito.
 *
 * A F2-T1 nao coleta a moeda da conta e a F2-T7 soma sem conversao: escrever
 * "R$" seria inventar o dado (a conta pode estar em USD). O aviso que a propria
 * API manda junto do numero ("Somado sem conversao de moeda...") e o que explica
 * o numero. Some quando `currency` for ingerida.
 */
export function formatMetricValue(value: number | null, unit: MetricUnit): string {
  if (value === null || !Number.isFinite(value)) {
    return EMPTY_VALUE;
  }
  switch (unit) {
    case 'currency':
      return DECIMAL.format(value);
    case 'percent':
      return `${DECIMAL.format(value)}%`;
    case 'rank':
      return RANK.format(value);
    case 'ratio':
      return `${DECIMAL.format(value)}x`;
    case 'count':
      return INTEGER.format(value);
  }
}

/**
 * Variacao percentual vs. periodo anterior. `null` (base zero ou ausente, onde
 * a API se recusa a devolver Infinity) devolve `null` aqui tambem — o card
 * simplesmente nao mostra delta, em vez de mentir um "0%".
 */
export function formatDelta(deltaPercent: number | null | undefined): string | null {
  if (deltaPercent === null || deltaPercent === undefined || !Number.isFinite(deltaPercent)) {
    return null;
  }
  const sign = deltaPercent > 0 ? '+' : '';
  return `${sign}${DECIMAL.format(deltaPercent)}%`;
}

export type DeltaDirection = 'up' | 'down';
export type DeltaTone = 'positive' | 'negative' | 'neutral';
export type MetricDirection = 'higher_is_better' | 'lower_is_better' | 'neutral';

export function deltaDirection(deltaPercent: number): DeltaDirection {
  return deltaPercent >= 0 ? 'up' : 'down';
}

// 🔴 "Subir e bom?" NAO e propriedade do dado — e interpretacao, e por isso
// mora aqui (mesmo argumento da composicao dos paineis: decisao de produto fica
// no front) e nao e derivada da unidade:
//
//   `position`  — subir de 3.2 para 5.8 e PIORAR (a unica metrica do projeto em
//                 que menor e melhor por definicao, nota da F2-T6);
//   `cpc/cpm/cpa` — sao `currency` como `spend`, mas custo por unidade subindo
//                 e ruim. Ler a unidade daria a resposta errada nos tres;
//   `spend`     — nem bom nem ruim. Investir mais nao e melhora nem piora, e
//                 pintar de verde seria mentira: fica NEUTRO.
//
// Quando esta tabela crescer, o lugar dela e o registro de metricas do backend
// (um campo `direction` ao lado de `unit`), servido pelo catalogo. Enquanto sao
// cinco entradas, duplicar seria pior que assumir.
const METRIC_DIRECTIONS: Readonly<Record<string, MetricDirection>> = {
  position: 'lower_is_better',
  cpc: 'lower_is_better',
  cpm: 'lower_is_better',
  cpa: 'lower_is_better',
  cpa_reported: 'lower_is_better',
  spend: 'neutral',
};

export function metricDirection(metricId: string): MetricDirection {
  return METRIC_DIRECTIONS[metricId] ?? 'higher_is_better';
}

/** A seta segue o numero; a COR segue o significado. */
export function deltaTone(metricId: string, direction: DeltaDirection): DeltaTone {
  const intent = metricDirection(metricId);
  if (intent === 'neutral') {
    return 'neutral';
  }
  const isUp = direction === 'up';
  return isUp === (intent === 'higher_is_better') ? 'positive' : 'negative';
}
