import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { axe } from 'vitest-axe';

import { KpiCard } from './kpi-card';

describe('KpiCard', () => {
  it('renders label, value and delta', () => {
    render(<KpiCard label="Receita" value="R$ 12.4k" delta={{ value: '+8,2%', direction: 'up' }} />);
    expect(screen.getByText('Receita')).toBeInTheDocument();
    expect(screen.getByText('R$ 12.4k')).toBeInTheDocument();
    expect(screen.getByText('+8,2%')).toBeInTheDocument();
  });

  it('marks aria-busy while loading', () => {
    const { container } = render(<KpiCard label="Receita" value="—" loading />);
    expect(container.querySelector('[data-slot="card"]')).toHaveAttribute('aria-busy', 'true');
  });

  it('surfaces the error state via role alert', () => {
    render(<KpiCard label="Receita" value="—" error="Falha ao carregar" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Falha ao carregar');
  });

  // A seta segue o numero; a cor segue o significado. E o caso de `position`,
  // em que subir e piorar — sem isto a tela pinta de verde uma queda de ranking.
  it('paints an up delta as destructive when the tone says it is a regression', () => {
    render(
      <KpiCard
        label="Posicao media"
        value="5,8"
        delta={{ value: '+2,6', direction: 'up', tone: 'negative' }}
      />,
    );
    expect(screen.getByText('+2,6').closest('span')).toHaveClass('text-destructive');
  });

  it('keeps a neutral delta muted (spend going up is neither good nor bad)', () => {
    render(
      <KpiCard
        label="Investimento"
        value="1.200,00"
        delta={{ value: '+8,2%', direction: 'up', tone: 'neutral' }}
      />,
    );
    expect(screen.getByText('+8,2%').closest('span')).toHaveClass('text-muted-foreground');
  });

  it('exposes the comparison reference to screen readers', () => {
    render(
      <KpiCard
        label="Cliques"
        value="1.204"
        delta={{ value: '+4,0%', direction: 'up', label: 'em relacao ao periodo anterior' }}
      />,
    );
    expect(screen.getByText('em relacao ao periodo anterior')).toHaveClass('sr-only');
  });

  it('renders an action in the header (ex.: o botao "explicar" da F2-T12)', () => {
    render(<KpiCard label="Receita" value="R$ 12.4k" action={<button>Explicar</button>} />);
    expect(screen.getByRole('button', { name: 'Explicar' })).toBeInTheDocument();
  });

  it('has no accessibility violations', async () => {
    const { container } = render(
      <KpiCard label="Receita" value="R$ 12.4k" delta={{ value: '-3,1%', direction: 'down' }} />,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
