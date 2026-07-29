// Tipos do payload da camada semantica (F2-T7) e da API de dashboards (F2-T8).
// Sem `server-only` nem `use server`: Server Components/Actions e client
// components importam daqui (mesma regra do chat-types.ts).

/** Unidade da metrica — o front formata a partir dela, nunca adivinhando pelo id. */
export type MetricUnit = 'currency' | 'count' | 'percent' | 'rank' | 'ratio';

/** Uma metrica como o catalogo (`GET /metrics/catalog`) a descreve. */
export interface ResolvedMetric {
  id: string;
  kind: 'measure' | 'ratio';
  label: string;
  description: string;
  unit: MetricUnit;
  formula: string;
  filterDimensions: string[];
  breakdownDimensions: string[];
  requiresDimension: string[];
  sources: string[];
  available: boolean;
  additive: boolean;
  components: string[];
  note?: string;
}

/** Par (fonte, conta) vinculado a um projeto — `GET /projects/:id/metric-sources`. */
export interface MetricSourcePair {
  source: string;
  accountId: string;
}

/** Numeros que entraram na conta, por medida gravada. */
export type MetricComponents = Record<string, number | null>;

export interface MetricValue {
  value: number | null;
  components: MetricComponents;
  sources: string[];
}

export interface MetricSeriesPoint extends MetricValue {
  ts: string;
}

interface ResultBase {
  metric: ResolvedMetric;
  warnings: string[];
}

/** Shape `value`: so o total do periodo. */
export interface ValueData extends ResultBase, MetricValue {
  from: string;
  to: string;
}

/** Shape `timeseries`: os baldes + o total. */
export interface TimeseriesData extends ResultBase {
  bucket: 'day' | 'week' | 'month';
  from: string;
  to: string;
  points: MetricSeriesPoint[];
  total: MetricValue;
}

export interface ComparePeriodData extends MetricValue {
  from: string;
  to: string;
}

/**
 * Shape `compare`: periodo atual + anterior. `deltaPercent` e `null` quando a
 * base e zero/ausente — a API se recusa a devolver Infinity, e o front nunca
 * deve transformar esse null em "0%".
 */
export interface CompareData extends ResultBase {
  current: ComparePeriodData;
  previous: ComparePeriodData;
  delta: number | null;
  deltaPercent: number | null;
}

/**
 * Resultado de UM painel do lote. `ok:false` isola o erro naquele painel — os
 * vizinhos continuam `ok:true` (F2-T8).
 */
export interface PanelResult {
  id: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

export interface DashboardQueryResponse {
  results: PanelResult[];
}
