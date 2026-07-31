'use client';

import { Sparkles } from 'lucide-react';
import * as React from 'react';

import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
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
import {
  kpiPanelId,
  seriesPanelId,
  type ChannelSpec,
  type DashboardFilters,
  type ExplainTarget,
} from '@/lib/dashboard-panels';
import { explainMetricAction } from '@/lib/explain-actions';
import {
  EMPTY_VALUE,
  deltaDirection,
  deltaTone,
  formatDelta,
  formatMetricValue,
} from '@/lib/metric-format';
import { MetricExplanation, type ExplainState } from './metric-explanation';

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
  /** Filtros do lote — o pedido de explicacao nasce deles (F2-T12). */
  filters: DashboardFilters;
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
  /**
   * O numero como a API o devolveu — janela inclusa. E o que vai ao agente
   * (F2-T12): resolver o periodo de novo no clique poderia explicar OUTRA
   * janela se o dia tiver virado entre o lote e o clique. `null` quando o
   * painel falhou: nao ha numero para explicar.
   */
  explain: Omit<ExplainTarget, 'channelId'> | null;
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
    return { label: fallbackLabel, value: EMPTY_VALUE, warnings: [], explain: null };
  }
  if (!result.ok) {
    return {
      label: fallbackLabel,
      value: EMPTY_VALUE,
      error: result.error ?? 'Falha ao carregar a metrica.',
      warnings: [],
      explain: null,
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
      explain: {
        metric: data.metric.id,
        from: data.current.from,
        to: data.current.to,
        currentValue: data.current.value,
        previousValue: data.previous.value,
      },
    };
  }

  const data = result.data as ValueData;
  return {
    label: data.metric.label,
    value: formatMetricValue(data.value, data.metric.unit),
    warnings: data.warnings,
    explain: {
      metric: data.metric.id,
      from: data.from,
      to: data.to,
      currentValue: data.value,
      // Sem comparacao ligada nao ha periodo anterior na tela — e o agente
      // busca a base sozinho com `compare_periods`.
      previousValue: null,
    },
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
  filters,
}: ChannelSectionProps) {
  const headingId = React.useId();
  const baseId = React.useId();
  const explanationId = `${baseId}-explanation`;
  const explainButtonId = (metricId: string) => `${baseId}-explain-${metricId}`;

  // Uma explicacao aberta por secao: abrir outro KPI troca o conteudo, em vez
  // de empilhar N runs (cada um custa dinheiro) na mesma tela.
  const [open, setOpen] = React.useState<{
    metricId: string;
    label: string;
    target: ExplainTarget;
  } | null>(null);
  const [explainState, setExplainState] = React.useState<ExplainState>({ kind: 'loading' });
  // Mesma guarda de resposta obsoleta do workspace: uma explicacao antiga que
  // chegue depois da nova nao pode sobrescrever a nova.
  const runToken = React.useRef(0);

  const runExplain = React.useCallback(
    async (target: ExplainTarget) => {
      const token = ++runToken.current;
      setExplainState({ kind: 'loading' });
      const result = await explainMetricAction(filters, target);
      if (token === runToken.current) {
        setExplainState(result);
      }
    },
    [filters],
  );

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
            {kpis.map(({ metricId, view }) => {
              const target: ExplainTarget | null = view.explain
                ? { channelId: channel.id, ...view.explain }
                : null;
              return (
                <KpiCard
                  key={metricId}
                  label={view.label}
                  value={view.value}
                  delta={view.delta}
                  error={view.error}
                  loading={loading}
                  action={
                    // So oferece explicacao quando ha numero: card carregando ou
                    // com erro nao tem o que explicar (e o run custaria dinheiro).
                    !loading && target ? (
                      <Button
                        id={explainButtonId(metricId)}
                        size="icon-sm"
                        variant="ghost"
                        // O nome carrega metrica E canal: sao ate 14 botoes na
                        // pagina, e "Explicar" repetido 14 vezes nao diz nada a
                        // quem navega por leitor de tela.
                        aria-label={`Explicar variacao de ${view.label} em ${channel.label}`}
                        aria-expanded={open?.metricId === metricId}
                        aria-controls={explanationId}
                        onClick={() => {
                          setOpen({ metricId, label: view.label, target });
                          void runExplain(target);
                        }}
                      >
                        <Sparkles aria-hidden="true" />
                      </Button>
                    ) : undefined
                  }
                />
              );
            })}
          </div>

          {open ? (
            <MetricExplanation
              // `key` pelo KPI: trocar de metrica REMONTA o card, o que reposta
              // o foco no conteudo novo em vez de deixa-lo no botao anterior.
              key={open.metricId}
              id={explanationId}
              metricLabel={open.label}
              channelLabel={channel.label}
              state={explainState}
              onRetry={() => void runExplain(open.target)}
              onClose={() => {
                const trigger = document.getElementById(explainButtonId(open.metricId));
                setOpen(null);
                // Fechar sem devolver o foco deixaria quem usa teclado no
                // inicio da pagina.
                trigger?.focus();
              }}
            />
          ) : null}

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
