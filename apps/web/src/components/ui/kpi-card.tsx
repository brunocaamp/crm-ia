import { TrendingDown, TrendingUp } from 'lucide-react';
import * as React from 'react';

import { cn } from '@/lib/utils';
import { Card, CardContent, CardHeader } from './card';

type KpiDelta = {
  value: string;
  /** Sentido do numero: define a seta. */
  direction: 'up' | 'down';
  /**
   * Significado da variacao: define a COR. Default = o sentido (subir e bom).
   * Existe porque as duas coisas nao andam sempre juntas — em `position` (menor
   * e melhor) e em custo por clique, subir e piorar; em investimento, subir nao
   * e bom nem ruim (`neutral`). Sem isso a tela pinta de verde uma piora.
   */
  tone?: 'positive' | 'negative' | 'neutral';
  /** Referencial da comparacao, lido so por leitor de tela (ex.: "vs. periodo anterior"). */
  label?: string;
};

const deltaToneClass = {
  positive: 'text-success',
  negative: 'text-destructive',
  neutral: 'text-muted-foreground',
} as const;

type KpiCardProps = Omit<React.ComponentProps<typeof Card>, 'children'> & {
  label: string;
  value: React.ReactNode;
  /** Variacao vs periodo anterior; cor segue a direcao (success/destructive). */
  delta?: KpiDelta;
  icon?: React.ComponentType<{ className?: string }>;
  loading?: boolean;
  /** Mensagem de erro (ex.: falha ao carregar a metrica). */
  error?: string;
  /**
   * Controle no canto do header (ex.: o botao "explicar este numero" da
   * F2-T12). Slot generico de proposito: o design system nao conhece as acoes
   * de um modulo — quem sabe o que fazer com o numero e a tela que o usa.
   */
  action?: React.ReactNode;
};

/** Cartao de metrica de dashboard. Estados: default / loading / error. */
function KpiCard({
  label,
  value,
  delta,
  icon: Icon,
  loading = false,
  error,
  action,
  className,
  ...props
}: KpiCardProps) {
  return (
    <Card className={cn('gap-4', className)} aria-busy={loading || undefined} {...props}>
      <CardHeader className="flex-row items-center justify-between gap-2">
        <span className="text-sm font-medium text-muted-foreground">{label}</span>
        <span className="flex shrink-0 items-center gap-1">
          {Icon ? (
            <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : null}
          {action}
        </span>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="flex flex-col gap-2" aria-hidden="true">
            <div className="h-7 w-24 animate-pulse rounded-md bg-muted" />
            <div className="h-4 w-16 animate-pulse rounded-md bg-muted" />
          </div>
        ) : error ? (
          <p role="alert" className="text-sm font-medium text-destructive">
            {error}
          </p>
        ) : (
          <div className="flex flex-col gap-1">
            <span className="font-heading text-2xl font-semibold tracking-tight text-foreground">
              {value}
            </span>
            {delta ? (
              <span
                className={cn(
                  'inline-flex items-center gap-1 text-sm font-medium',
                  deltaToneClass[delta.tone ?? (delta.direction === 'up' ? 'positive' : 'negative')],
                )}
              >
                {delta.direction === 'up' ? (
                  <TrendingUp className="size-4" aria-hidden="true" />
                ) : (
                  <TrendingDown className="size-4" aria-hidden="true" />
                )}
                {delta.value}
                {delta.label ? <span className="sr-only"> {delta.label}</span> : null}
              </span>
            ) : null}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export { KpiCard };
