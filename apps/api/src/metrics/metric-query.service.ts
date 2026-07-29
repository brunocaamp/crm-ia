import { Injectable } from '@nestjs/common';
import type { SQL } from 'drizzle-orm';
import { TenantDbService } from '../db/tenant-db.service';
import type { ResolvedMetric } from './registry/metric-definition';
import { listMetrics, resolveById } from './registry/metric-registry';
import {
  planQuery,
  type BucketUnit,
  type MetricQueryRequest,
  type MetricScopePair,
  type QueryPlan,
} from './query/metric-plan';
import {
  buildMetricQuery,
  componentColumn,
  type QueryShape,
} from './query/metric-sql';

// Numeros que entraram na conta, por medida (`{spend: 1200, actions: 40}`).
// Viajam ao lado do valor de proposito: sao o conteudo do "Explain this metric"
// e o que deixa o criterio "mesmo valor por qualquer caminho" auditavel de fora.
export type MetricComponents = Record<string, number | null>;

export interface MetricValue {
  value: number | null;
  components: MetricComponents;
  sources: string[];
}

export interface MetricSeriesPoint extends MetricValue {
  ts: string;
}

export interface MetricBreakdownRow extends MetricValue {
  key: string | null;
}

interface ResultBase {
  metric: ResolvedMetric;
  warnings: readonly string[];
}

export interface TimeseriesResult extends ResultBase {
  bucket: BucketUnit;
  from: string;
  to: string;
  points: MetricSeriesPoint[];
  total: MetricValue;
}

export interface BreakdownResult extends ResultBase {
  dimension: string;
  from: string;
  to: string;
  rows: MetricBreakdownRow[];
  total: MetricValue;
}

export interface ComparePeriodResult extends MetricValue {
  from: string;
  to: string;
}

export interface CompareResult extends ResultBase {
  current: ComparePeriodResult;
  previous: ComparePeriodResult;
  delta: number | null;
  deltaPercent: number | null;
}

export interface ValueResult extends ResultBase, MetricValue {
  from: string;
  to: string;
}

export interface Period {
  from: Date;
  to: Date;
}

export interface QueryOptions {
  scope?: readonly MetricScopePair[] | null;
}

function toNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  // `sum()` de double precision volta como number; a defesa e para nao deixar
  // um NaN/string chegar ao JSON como se fosse numero.
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toSources(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string')
    : [];
}

const EMPTY_VALUE = (plan: QueryPlan): MetricValue => ({
  value: null,
  components: Object.fromEntries(
    plan.components.map((component) => [component.storedMetric, null]),
  ),
  sources: [],
});

// Leitura da camada semantica (F2-T7). As tres formas de consulta chamam o
// MESMO builder — nao existe caminho alternativo que produza outro numero.
@Injectable()
export class MetricQueryService {
  constructor(private readonly tenantDb: TenantDbService) {}

  catalog(): ResolvedMetric[] {
    return listMetrics();
  }

  explain(metricId: string): ResolvedMetric {
    return resolveById(metricId);
  }

  private async run(
    tenantId: string,
    plan: QueryPlan,
    shape: QueryShape,
  ): Promise<Record<string, unknown>[]> {
    const query: SQL = buildMetricQuery(plan, shape, tenantId);
    const result = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx.execute(query),
    );
    return result.rows;
  }

  private toValue(plan: QueryPlan, row: Record<string, unknown>): MetricValue {
    const components: MetricComponents = {};
    for (const component of plan.components) {
      components[component.storedMetric] = toNumber(
        row[componentColumn(component)],
      );
    }
    return {
      value: toNumber(row.value),
      components,
      sources: toSources(row.sources),
    };
  }

  private async total(tenantId: string, plan: QueryPlan): Promise<MetricValue> {
    const [row] = await this.run(tenantId, plan, 'total');
    // Sem GROUP BY o Postgres sempre devolve uma linha, mesmo com zero pontos;
    // o fallback cobre so o caso degenerado.
    return row ? this.toValue(plan, row) : EMPTY_VALUE(plan);
  }

  // Shape "value" (F2-T8): so o total do periodo, sem serie nem periodo
  // anterior. E o formato de um card de KPI — pedir `timeseries`/`compare`
  // pra isso computaria buckets/janela anterior que a UI nem usa, o que vai
  // contra o proprio motivo do card de dashboards existir (queries a mais).
  async value(
    tenantId: string,
    request: MetricQueryRequest,
    options: QueryOptions = {},
  ): Promise<ValueResult> {
    const plan = planQuery({ ...request, breakdown: undefined }, options);
    const value = await this.total(tenantId, plan);
    return {
      metric: plan.metric,
      from: plan.from.toISOString(),
      to: plan.to.toISOString(),
      warnings: plan.warnings,
      ...value,
    };
  }

  async timeseries(
    tenantId: string,
    request: MetricQueryRequest,
    options: QueryOptions = {},
  ): Promise<TimeseriesResult> {
    const plan = planQuery({ ...request, breakdown: undefined }, options);
    const [rows, total] = await Promise.all([
      this.run(tenantId, plan, 'timeseries'),
      this.total(tenantId, plan),
    ]);

    return {
      metric: plan.metric,
      bucket: plan.bucket,
      from: plan.from.toISOString(),
      to: plan.to.toISOString(),
      points: rows.map((row) => ({
        ts:
          row.bucket instanceof Date
            ? row.bucket.toISOString()
            : String(row.bucket),
        ...this.toValue(plan, row),
      })),
      total,
      warnings: plan.warnings,
    };
  }

  async breakdown(
    tenantId: string,
    request: MetricQueryRequest,
    options: QueryOptions = {},
  ): Promise<BreakdownResult> {
    const plan = planQuery(request, options);
    if (plan.breakdown === null) {
      // Nunca acontece pelo controller (o DTO exige a dimensao); vale como
      // guarda de programacao.
      throw new Error('breakdown exige uma dimensao');
    }
    const [rows, total] = await Promise.all([
      this.run(tenantId, plan, 'breakdown'),
      this.total(tenantId, plan),
    ]);

    return {
      metric: plan.metric,
      dimension: plan.breakdown.key,
      from: plan.from.toISOString(),
      to: plan.to.toISOString(),
      rows: rows.map((row) => ({
        key: typeof row.dim === 'string' ? row.dim : null,
        ...this.toValue(plan, row),
      })),
      total,
      warnings: plan.warnings,
    };
  }

  // Periodo anterior: o informado, ou a janela imediatamente anterior de MESMA
  // duracao. Derivar em vez de exigir evita o erro classico de comparar 30 dias
  // com 28 e concluir que o mes foi pior.
  static previousPeriod(current: Period): Period {
    const length = current.to.getTime() - current.from.getTime();
    return {
      from: new Date(current.from.getTime() - length),
      to: new Date(current.from.getTime()),
    };
  }

  async compare(
    tenantId: string,
    request: MetricQueryRequest,
    previousPeriod: Period | undefined,
    options: QueryOptions = {},
  ): Promise<CompareResult> {
    const previous =
      previousPeriod ??
      MetricQueryService.previousPeriod({ from: request.from, to: request.to });

    const currentPlan = planQuery(
      { ...request, breakdown: undefined },
      options,
    );
    const previousPlan = planQuery(
      {
        ...request,
        breakdown: undefined,
        from: previous.from,
        to: previous.to,
      },
      options,
    );

    const [currentValue, previousValue] = await Promise.all([
      this.total(tenantId, currentPlan),
      this.total(tenantId, previousPlan),
    ]);

    const delta =
      currentValue.value !== null && previousValue.value !== null
        ? currentValue.value - previousValue.value
        : null;
    // Base zero (ou ausente) nao tem variacao percentual definida — devolver
    // Infinity seria pior do que dizer "nao da para calcular".
    const deltaPercent =
      delta !== null &&
      previousValue.value !== null &&
      previousValue.value !== 0
        ? (delta / Math.abs(previousValue.value)) * 100
        : null;

    return {
      metric: currentPlan.metric,
      current: {
        from: currentPlan.from.toISOString(),
        to: currentPlan.to.toISOString(),
        ...currentValue,
      },
      previous: {
        from: previousPlan.from.toISOString(),
        to: previousPlan.to.toISOString(),
        ...previousValue,
      },
      delta,
      deltaPercent,
      warnings: currentPlan.warnings,
    };
  }
}
