'use client';

import * as React from 'react';

import { Alert } from '@/components/ui/alert';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { KpiCard } from '@/components/ui/kpi-card';
import { LineChart, type LineChartPoint } from '@/components/ui/line-chart';
import type {
  CompareData,
  PanelResult,
  ResolvedMetric,
  TimeseriesData,
  ValueData,
} from '@/lib/dashboard-types';
import { kpiPanelId, seriesPanelId, type ChannelSpec } from '@/lib/dashboard-panels';
import {
  EMPTY_VALUE,
  deltaDirection,
  deltaTone,
  formatDelta,
  formatMetricValue,
} from '@/lib/metric-format';

interface ChannelSectionProps {
  channel: ChannelSpec;
  /** Resultado do lote indexado por id de painel. */
  results: Map<string, PanelResult>;
  /** Catalogo por id de metrica — da rotulo/unidade mesmo quando o painel falha. */
  catalog: Map<string, ResolvedMetric>;
  loading: boolean;
  /** Espelha o filtro: define se os KPIs vieram como `compare` ou `value`. */
  compare: boolean;
  /** O projeto tem alguma conta vinculada NESTE canal (F2-T7). */
  linked: boolean;
}

const DAY_LABEL = new Intl.DateTimeFormat('pt-BR', {
  day: '2-digit',
  month: '2-digit',
  timeZone: 'UTC',
});

interface KpiView {
  label: string;
  value: string;
  delta?: {
    value: string;
    direction: 'up' | 'down';
    tone: 'positive' | 'negative' | 'neutral';
    label: string;
  };
  error?: string;
  warnings: string[];
}

// Le um painel de KPI. O proprio resultado carrega a metrica resolvida
// (rotulo/unidade), entao a formatacao nao depende de tabela paralela no front;
// o catalogo so entra quando o painel falhou e nao ha resposta para ler.
function readKpi(
  metricId: string,
  result: PanelResult | undefined,
  catalog: Map<string, ResolvedMetric>,
  compare: boolean,
): KpiView {
  const fallbackLabel = catalog.get(metricId)?.label ?? metricId;

  if (!result) {
    return { label: fallbackLabel, value: EMPTY_VALUE, warnings: [] };
  }
  if (!result.ok) {
    return {
      label: fallbackLabel,
      value: EMPTY_VALUE,
      error: result.error ?? 'Falha ao carregar a metrica.',
      warnings: [],
    };
  }

  if (compare) {
    const data = result.data as CompareData;
    const percent = formatDelta(data.deltaPercent);
    const direction = deltaDirection(data.deltaPercent ?? 0);
    return {
      label: data.metric.label,
      value: formatMetricValue(data.current.value, data.metric.unit),
      // `deltaPercent: null` (base zero) NAO vira "0%": o card simplesmente
      // nao mostra variacao, porque nao existe variacao definida.
      delta: percent
        ? {
            value: percent,
            direction,
            tone: deltaTone(data.metric.id, direction),
            label: 'em relacao ao periodo anterior',
          }
        : undefined,
      warnings: data.warnings,
    };
  }

  const data = result.data as ValueData;
  return {
    label: data.metric.label,
    value: formatMetricValue(data.value, data.metric.unit),
    warnings: data.warnings,
  };
}

function readSeries(result: PanelResult | undefined): {
  points: LineChartPoint[];
  metric: ResolvedMetric | null;
  error?: string;
  warnings: string[];
} {
  if (!result) {
    return { points: [], metric: null, warnings: [] };
  }
  if (!result.ok) {
    return {
      points: [],
      metric: null,
      error: result.error ?? 'Falha ao carregar a serie.',
      warnings: [],
    };
  }
  const data = result.data as TimeseriesData;
  return {
    points: data.points.map((point) => ({
      label: DAY_LABEL.format(new Date(point.ts)),
      value: point.value,
    })),
    metric: data.metric,
    warnings: data.warnings,
  };
}

/**
 * Uma secao = um canal. Todo painel dela ja veio com `source` e `level` fixados
 * (ver dashboard-panels.ts) — a secao so exibe. Os avisos que a API manda junto
 * do numero ("somado sem conversao de moeda", "reach nao e aditiva") sao
 * agregados sem repeticao num alerta so, em vez de um icone por card.
 */
export function ChannelSection({
  channel,
  results,
  catalog,
  loading,
  compare,
  linked,
}: ChannelSectionProps) {
  const headingId = React.useId();

  const kpis = channel.kpis.map((metricId) => ({
    metricId,
    view: readKpi(metricId, results.get(kpiPanelId(channel.id, metricId)), catalog, compare),
  }));
  const series = readSeries(results.get(seriesPanelId(channel.id)));

  const warnings = [...new Set([...kpis.flatMap((kpi) => kpi.view.warnings), ...series.warnings])];
  const seriesMetric = series.metric ?? catalog.get(channel.series) ?? null;
  const seriesLabel = seriesMetric?.label ?? channel.series;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-4">
      <div className="flex items-center gap-3">
        <h3 id={headingId} className="font-heading text-lg font-semibold text-foreground">
          {channel.label}
        </h3>
        <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
          {channel.group === 'paid' ? 'Pago' : 'Organico'}
        </span>
      </div>

      {!linked ? (
        // Vazio com causa e acao claras — diferente de "sem dados no periodo".
        <Alert variant="info" title="Canal sem conta vinculada">
          Nenhuma conta de {channel.label} esta vinculada a este projeto. Vincule em Fontes de dados
          para ver as metricas aqui.
        </Alert>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {kpis.map(({ metricId, view }) => (
              <KpiCard
                key={metricId}
                label={view.label}
                value={view.value}
                delta={view.delta}
                error={view.error}
                loading={loading}
              />
            ))}
          </div>

          <Card>
            <CardHeader>
              <CardTitle>{seriesLabel} por dia</CardTitle>
            </CardHeader>
            <CardContent>
              {series.error ? (
                <p role="alert" className="text-sm font-medium text-destructive">
                  {series.error}
                </p>
              ) : (
                <LineChart
                  title={`${seriesLabel} por dia — ${channel.label}`}
                  valueLabel={seriesLabel}
                  points={series.points}
                  loading={loading}
                  formatValue={(value) => formatMetricValue(value, seriesMetric?.unit ?? 'count')}
                />
              )}
            </CardContent>
          </Card>

          {warnings.length > 0 ? (
            <Alert variant="warning" title="Como ler estes numeros">
              <ul className="flex list-disc flex-col gap-1 pl-4">
                {warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </Alert>
          ) : null}
        </>
      )}
    </section>
  );
}
