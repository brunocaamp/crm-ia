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

  it('has no accessibility violations', async () => {
    const { container } = render(
      <KpiCard label="Receita" value="R$ 12.4k" delta={{ value: '-3,1%', direction: 'down' }} />,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
