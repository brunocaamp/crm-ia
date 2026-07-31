import type { Meta, StoryObj } from '@storybook/react-vite';
import { Activity, DollarSign, Sparkles, Users } from 'lucide-react';

import { Button } from './button';
import { KpiCard } from './kpi-card';

const meta = {
  title: 'UI/KpiCard',
  component: KpiCard,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
  args: {
    label: 'Receita',
    value: 'R$ 12.480',
    icon: DollarSign,
    delta: { value: '+8,2% vs. mes anterior', direction: 'up' },
  },
} satisfies Meta<typeof KpiCard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const NegativeDelta: Story = {
  args: {
    label: 'Custo por lead',
    value: 'R$ 4,20',
    icon: Activity,
    delta: { value: '-3,1% vs. mes anterior', direction: 'down' },
  },
};

// A seta segue o numero, a cor segue o significado. Subir a posicao media na
// busca e PIORAR: seta pra cima, cor destrutiva.
export const ToneOverride: Story = {
  args: {
    label: 'Posicao media (Search Console)',
    value: '5,8',
    icon: Activity,
    delta: { value: '+2,6', direction: 'up', tone: 'negative', label: 'vs. periodo anterior' },
  },
};

// Investir mais nao e melhora nem piora — pintar de verde seria mentira.
export const ToneNeutral: Story = {
  args: {
    label: 'Investimento',
    value: '12.480,00',
    icon: DollarSign,
    delta: { value: '+8,2%', direction: 'up', tone: 'neutral', label: 'vs. periodo anterior' },
  },
};

// Slot de acao no header — o botao "explicar este numero" da F2-T12 vive aqui.
export const WithAction: Story = {
  args: {
    label: 'Investimento',
    value: '12.480,00',
    icon: DollarSign,
    delta: { value: '+8,2%', direction: 'up', tone: 'neutral' },
    action: (
      <Button size="icon-sm" variant="ghost" aria-label="Explicar variacao de Investimento">
        <Sparkles aria-hidden="true" />
      </Button>
    ),
  },
};

export const Loading: Story = {
  args: { label: 'Usuarios ativos', value: '—', icon: Users, loading: true },
};

export const Error: Story = {
  args: { label: 'Usuarios ativos', value: '—', icon: Users, error: 'Falha ao carregar a metrica.' },
};

export const Grid: Story = {
  render: () => (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
      <KpiCard
        label="Receita"
        value="R$ 12.480"
        icon={DollarSign}
        delta={{ value: '+8,2%', direction: 'up' }}
      />
      <KpiCard
        label="Usuarios ativos"
        value="3.204"
        icon={Users}
        delta={{ value: '+1,4%', direction: 'up' }}
      />
      <KpiCard
        label="Custo por lead"
        value="R$ 4,20"
        icon={Activity}
        delta={{ value: '-3,1%', direction: 'down' }}
      />
    </div>
  ),
};
