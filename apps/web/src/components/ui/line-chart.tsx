import * as React from 'react';

import { cn } from '@/lib/utils';

export interface LineChartPoint {
  /** Rotulo do eixo X (data ja formatada). */
  label: string;
  /** `null` = sem dado no ponto: a linha QUEBRA, nao cai para zero. */
  value: number | null;
}

type LineChartProps = Omit<React.ComponentProps<'figure'>, 'title'> & {
  points: LineChartPoint[];
  /** Descricao do grafico para leitor de tela (vira o aria-label do <svg>). */
  title: string;
  /** Formata o valor na tabela acessivel. Default: o numero cru. */
  formatValue?: (value: number | null) => string;
  /** Cabecalho da coluna de valor na tabela acessivel. */
  valueLabel?: string;
  loading?: boolean;
  emptyMessage?: string;
};

// Sistema de coordenadas interno. `preserveAspectRatio="none"` estica o desenho
// para qualquer largura sem JS de medicao (nada de ResizeObserver, que o jsdom
// nao tem — e por isso este grafico e testavel de verdade); o
// `vector-effect="non-scaling-stroke"` impede que esse esticamento deforme a
// espessura das linhas.
const VIEW_W = 100;
const VIEW_H = 40;
const PAD_Y = 2;

interface Projected {
  x: number;
  y: number;
}

function project(points: LineChartPoint[]): (Projected | null)[] {
  const values = points
    .map((point) => point.value)
    .filter((value): value is number => value !== null && Number.isFinite(value));
  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min;
  const usable = VIEW_H - PAD_Y * 2;
  const stepX = points.length > 1 ? VIEW_W / (points.length - 1) : 0;

  return points.map((point, index) => {
    if (point.value === null || !Number.isFinite(point.value)) {
      return null;
    }
    // Serie constante (span 0) desenha no meio: encostar no topo ou na base
    // sugeriria um maximo/minimo que nao existe.
    const ratio = span === 0 ? 0.5 : (point.value - min) / span;
    return {
      x: points.length > 1 ? index * stepX : VIEW_W / 2,
      y: VIEW_H - PAD_Y - ratio * usable,
    };
  });
}

/** Segmentos contiguos: um buraco (null) interrompe a linha em vez de liga-la. */
function toSegments(projected: (Projected | null)[]): Projected[][] {
  const segments: Projected[][] = [];
  let current: Projected[] = [];
  for (const point of projected) {
    if (point === null) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      continue;
    }
    current.push(point);
  }
  if (current.length > 0) {
    segments.push(current);
  }
  return segments;
}

function toPath(segment: Projected[]): string {
  return segment
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(2)} ${point.y.toFixed(2)}`)
    .join(' ');
}

/**
 * Grafico de linha do design system. SVG proprio em vez de biblioteca: cor e
 * espessura saem dos tokens (`--chart-1`, `--border`) como em qualquer outro
 * componente, e a acessibilidade — a parte que biblioteca de grafico costuma
 * deixar por ultimo — e o <svg role="img"> com rotulo MAIS uma tabela `sr-only`
 * com os pontos. Quem usa leitor de tela recebe o dado, nao "imagem".
 */
function LineChart({
  points,
  title,
  formatValue = (value) => (value === null ? '—' : String(value)),
  valueLabel = 'Valor',
  loading = false,
  emptyMessage = 'Sem dados no periodo.',
  className,
  ...props
}: LineChartProps) {
  const captionId = React.useId();
  const hasData = points.some((point) => point.value !== null && Number.isFinite(point.value));

  if (loading) {
    return (
      <figure
        data-slot="line-chart"
        aria-busy="true"
        className={cn('flex flex-col gap-2', className)}
        {...props}
      >
        <div className="h-40 w-full animate-pulse rounded-lg bg-muted" aria-hidden="true" />
        <figcaption className="sr-only">{title} — carregando</figcaption>
      </figure>
    );
  }

  if (!hasData) {
    return (
      <figure
        data-slot="line-chart"
        className={cn('flex flex-col gap-2', className)}
        {...props}
      >
        <div className="flex h-40 w-full items-center justify-center rounded-lg border border-dashed border-border">
          <p className="text-sm text-muted-foreground">{emptyMessage}</p>
        </div>
        <figcaption className="sr-only">{title}</figcaption>
      </figure>
    );
  }

  const projected = project(points);
  const segments = toSegments(projected);
  const first = points[0];
  const last = points[points.length - 1];

  return (
    <figure data-slot="line-chart" className={cn('flex flex-col gap-2', className)} {...props}>
      <svg
        role="img"
        aria-label={title}
        viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
        preserveAspectRatio="none"
        className="h-40 w-full text-chart-1"
      >
        {[0.25, 0.5, 0.75].map((ratio) => (
          <line
            key={ratio}
            x1={0}
            x2={VIEW_W}
            y1={VIEW_H * ratio}
            y2={VIEW_H * ratio}
            className="stroke-border"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {segments.map((segment) => (
          <path
            key={toPath(segment)}
            d={toPath(segment)}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        ))}
        {/* Serie de um ponto so nao desenha linha — marca o ponto. */}
        {segments
          .filter((segment) => segment.length === 1)
          .map((segment) => (
            <circle
              key={`${segment[0].x}-${segment[0].y}`}
              cx={segment[0].x}
              cy={segment[0].y}
              r={2}
              fill="currentColor"
              vectorEffect="non-scaling-stroke"
            />
          ))}
      </svg>

      <div className="flex justify-between text-xs text-muted-foreground" aria-hidden="true">
        <span>{first.label}</span>
        <span>{last.label}</span>
      </div>

      {/* O dado por tras da figura. `sr-only` porque a versao visual e o grafico. */}
      <table className="sr-only">
        <caption id={captionId}>{title}</caption>
        <thead>
          <tr>
            <th scope="col">Data</th>
            <th scope="col">{valueLabel}</th>
          </tr>
        </thead>
        <tbody>
          {points.map((point) => (
            <tr key={point.label}>
              <th scope="row">{point.label}</th>
              <td>{formatValue(point.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

export { LineChart };
