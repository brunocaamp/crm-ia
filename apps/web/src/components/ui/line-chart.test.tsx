import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { axe } from 'vitest-axe';

import { LineChart } from './line-chart';

const points = [
  { label: '01/06', value: 10 },
  { label: '02/06', value: 30 },
  { label: '03/06', value: 20 },
];

describe('LineChart', () => {
  it('desenha a serie como um path e rotula o svg', () => {
    const { container } = render(<LineChart title="Investimento por dia" points={points} />);

    expect(screen.getByRole('img', { name: 'Investimento por dia' })).toBeInTheDocument();
    expect(container.querySelectorAll('path')).toHaveLength(1);
  });

  it('expoe os pontos numa tabela acessivel (o dado, nao so a figura)', () => {
    render(
      <LineChart
        title="Investimento por dia"
        valueLabel="Investimento"
        points={points}
        formatValue={(value) => (value === null ? '—' : `${value},00`)}
      />,
    );

    const table = screen.getByRole('table', { name: 'Investimento por dia' });
    expect(table).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: '02/06' })).toBeInTheDocument();
    expect(screen.getByText('30,00')).toBeInTheDocument();
  });

  it('um buraco (null) QUEBRA a linha em vez de puxa-la para zero', () => {
    // Zero e um numero; ausencia nao e. Ligar os dois lados desenharia uma
    // queda que nao aconteceu.
    const { container } = render(
      <LineChart
        title="Serie com buraco"
        points={[
          { label: '01/06', value: 10 },
          { label: '02/06', value: null },
          { label: '03/06', value: 20 },
        ]}
      />,
    );

    expect(container.querySelectorAll('path')).toHaveLength(2);
  });

  it('serie constante nao encosta no topo nem na base', () => {
    const { container } = render(
      <LineChart
        title="Serie constante"
        points={points.map((point) => ({ ...point, value: 7 }))}
      />,
    );

    const d = container.querySelector('path')?.getAttribute('d') ?? '';
    expect(d).toContain('20.00');
  });

  it('estado de loading marca aria-busy e nao desenha a serie', () => {
    const { container } = render(<LineChart title="Investimento" points={points} loading />);

    expect(container.querySelector('[data-slot="line-chart"]')).toHaveAttribute(
      'aria-busy',
      'true',
    );
    expect(container.querySelector('svg')).toBeNull();
  });

  it('estado vazio explica em vez de mostrar uma linha em zero', () => {
    render(
      <LineChart
        title="Investimento"
        points={points.map((point) => ({ ...point, value: null }))}
      />,
    );

    expect(screen.getByText('Sem dados no periodo.')).toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('nao tem violacoes de acessibilidade', async () => {
    const { container } = render(<LineChart title="Investimento por dia" points={points} />);
    expect(await axe(container)).toHaveNoViolations();
  });
});
