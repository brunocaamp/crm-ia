import type { MetricGranularity } from '../../db/schema/metrics';
import type {
  MeasureAggregation,
  MeasureDefinition,
  ResolvedMetric,
} from '../registry/metric-definition';
import {
  COLUMN_DIMENSIONS,
  componentsOf,
  getDefinition,
  resolve,
} from '../registry/metric-registry';

// Plano de consulta (F2-T7): pedido do usuario + registro -> tudo que o SQL
// precisa saber, ja VALIDADO.
//
// Modulo PURO, pelo mesmo motivo dos normalizers dos adapters: e a parte densa
// em regra, e regra densa pede teste sem banco. Tambem e a fronteira de
// seguranca — depois daqui, nada que veio do usuario e desconhecido: metrica e
// dimensao ja passaram pela allowlist do registro, e o resto vira bind param.

export type BucketUnit = 'day' | 'week' | 'month';
export const BUCKET_UNITS: readonly BucketUnit[] = ['day', 'week', 'month'];

const GRANULARITIES: readonly MetricGranularity[] = ['day', 'hour'];

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

// Erro de pedido invalido. O controller traduz para 400 — nunca 500: pedir uma
// metrica que nao existe e erro do chamador.
export class MetricQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetricQueryError';
  }
}

// Par (fonte, conta) que um projeto abrange.
export interface MetricScopePair {
  source: string;
  accountId: string;
}

export interface MetricQueryRequest {
  metric: string;
  from: Date;
  to: Date;
  // Granularidade GRAVADA a ser lida (nao o balde de saida). Fixada sempre:
  // sem isso, uma ingestao horaria futura da mesma conta somaria em cima da
  // diaria e dobraria todo numero.
  granularity?: MetricGranularity;
  bucket?: BucketUnit;
  source?: string;
  accountId?: string;
  filters?: Record<string, string>;
  breakdown?: string;
  limit?: number;
  order?: 'asc' | 'desc';
}

// Um componente do plano: uma medida de metric_points, com os filtros que se
// aplicam A ELA (nao aos outros) e o apelido seguro que a monta no SQL.
export interface PlannedComponent {
  measureId: string;
  storedMetric: string;
  // `m0`, `m1`... Gerado por nos: nunca sai texto de usuario no SQL.
  alias: string;
  filters: Readonly<Record<string, string>>;
  aggregation: MeasureAggregation;
  // Apelido do componente que serve de peso (media ponderada).
  weightAlias: string | null;
}

export interface BreakdownTarget {
  // `column` = coluna de metric_points (source/account_id); `dimension` = chave
  // do jsonb. Sao caminhos de SQL diferentes.
  kind: 'column' | 'dimension';
  key: string;
}

export interface QueryPlan {
  metric: ResolvedMetric;
  components: readonly PlannedComponent[];
  // Apelidos que entram na formula final. `denominatorAlias` null = a metrica e
  // uma medida, o valor e o proprio componente.
  numeratorAlias: string;
  denominatorAlias: string | null;
  scale: number;
  granularity: MetricGranularity;
  bucket: BucketUnit;
  from: Date;
  to: Date;
  source: string | null;
  accountId: string | null;
  // `null` = tenant inteiro. Lista VAZIA = projeto sem vinculo, e o SQL nao
  // devolve nada (fail-closed) — nunca "sem escopo, entao tudo".
  scope: readonly MetricScopePair[] | null;
  breakdown: BreakdownTarget | null;
  limit: number;
  order: 'asc' | 'desc';
  warnings: readonly string[];
}

export interface PlanOptions {
  scope?: readonly MetricScopePair[] | null;
}

function assertWindow(from: Date, to: Date): void {
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw new MetricQueryError('periodo invalido');
  }
  if (to.getTime() <= from.getTime()) {
    throw new MetricQueryError('periodo invalido (fim <= inicio)');
  }
}

function planFilters(
  measure: MeasureDefinition,
  filters: Record<string, string>,
): Record<string, string> {
  // 🔴 O filtro e POR COMPONENTE. `cpa` com `action_type=lead`: as linhas de
  // `spend` nao tem `action_type` e um WHERE global as eliminaria, zerando o
  // numerador — o CPL viraria null. Cada medida so recebe as chaves que ela
  // carrega; as demais ficam sem filtro, que e exatamente "investimento inteiro
  // dividido pelos leads".
  const applicable: Record<string, string> = {};
  for (const [key, value] of Object.entries(filters)) {
    if (measure.dimensions.includes(key)) {
      applicable[key] = value;
    }
  }
  return applicable;
}

export function planQuery(
  request: MetricQueryRequest,
  options: PlanOptions = {},
): QueryPlan {
  const definition = getDefinition(request.metric);
  if (!definition) {
    throw new MetricQueryError(`metrica desconhecida: ${request.metric}`);
  }
  const metric = resolve(definition);

  assertWindow(request.from, request.to);

  const granularity = request.granularity ?? 'day';
  if (!GRANULARITIES.includes(granularity)) {
    throw new MetricQueryError(`granularidade invalida: ${granularity}`);
  }
  const bucket = request.bucket ?? 'day';
  if (!BUCKET_UNITS.includes(bucket)) {
    throw new MetricQueryError(`balde invalido: ${bucket}`);
  }

  const filters = request.filters ?? {};
  for (const [key, value] of Object.entries(filters)) {
    if (!metric.filterDimensions.includes(key)) {
      throw new MetricQueryError(
        `dimensao invalida para ${metric.id}: ${key} (validas: ${metric.filterDimensions.join(', ')})`,
      );
    }
    if (typeof value !== 'string' || value.trim() === '') {
      throw new MetricQueryError(`valor de filtro vazio: ${key}`);
    }
  }

  let breakdown: BreakdownTarget | null = null;
  if (request.breakdown !== undefined) {
    const key = request.breakdown;
    if (!metric.breakdownDimensions.includes(key)) {
      throw new MetricQueryError(
        `nao da para quebrar ${metric.id} por ${key}: a dimensao precisa existir em TODOS os componentes (validas: ${metric.breakdownDimensions.join(', ')})`,
      );
    }
    breakdown = {
      kind: (COLUMN_DIMENSIONS as readonly string[]).includes(key)
        ? 'column'
        : 'dimension',
      key,
    };
  }

  // Exigencias que evitam contagem dupla (`level` sempre; `action_type` onde
  // couber). Sao satisfeitas fixando no filtro OU quebrando por elas — e
  // quebrar so e possivel quando a dimensao vale para todos os componentes, o
  // que deixa `cpa` com "fixar" como unico caminho, sem regra especial.
  const unresolved = metric.requiresDimension.filter(
    (required) =>
      filters[required] === undefined && breakdown?.key !== required,
  );
  if (unresolved.length > 0) {
    throw new MetricQueryError(
      `${metric.id} exige ${unresolved.join(', ')} fixado no filtro ou usado como breakdown (senao o numero conta a mesma coisa mais de uma vez)`,
    );
  }

  const measures = componentsOf(definition);
  const aliasOf = new Map<string, string>(
    measures.map((measure, index) => [measure.id, `m${index}`]),
  );
  const components: PlannedComponent[] = measures.map((measure) => ({
    measureId: measure.id,
    storedMetric: measure.storedMetric,
    alias: aliasOf.get(measure.id) as string,
    filters: planFilters(measure, filters),
    aggregation: measure.aggregation,
    weightAlias:
      measure.aggregation.kind === 'weighted_avg'
        ? (aliasOf.get(measure.aggregation.weight) ?? null)
        : null,
  }));

  const numeratorAlias = aliasOf.get(
    definition.kind === 'ratio' ? definition.numerator : definition.id,
  ) as string;
  const denominatorAlias =
    definition.kind === 'ratio'
      ? (aliasOf.get(definition.denominator) as string)
      : null;

  const warnings: string[] = [];
  if (!metric.available) {
    warnings.push(
      `nenhuma fonte ingerida emite ${metric.id} — o valor sai nulo, nao zero`,
    );
  }
  if (!metric.additive) {
    warnings.push(
      `${metric.id} nao e aditiva: o valor e deduplicado dentro de cada janela, entao somar dias ou contas superestima`,
    );
  }
  if (request.source && !metric.sources.includes(request.source)) {
    warnings.push(`a fonte ${request.source} nao emite ${metric.id}`);
  }
  if (metric.note) {
    warnings.push(metric.note);
  }
  if (
    options.scope !== null &&
    options.scope !== undefined &&
    options.scope.length === 0
  ) {
    warnings.push(
      'projeto sem fontes vinculadas — resultado vazio (nunca os dados do tenant inteiro)',
    );
  }

  return {
    metric,
    components,
    numeratorAlias,
    denominatorAlias,
    scale: definition.kind === 'ratio' ? definition.scale : 1,
    granularity,
    bucket,
    from: request.from,
    to: request.to,
    source: request.source ?? null,
    accountId: request.accountId ?? null,
    scope: options.scope ?? null,
    breakdown,
    limit: Math.min(Math.max(request.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT),
    order: request.order === 'asc' ? 'asc' : 'desc',
    warnings,
  };
}
