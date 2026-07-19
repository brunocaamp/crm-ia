import type { Meta, StoryObj } from '@storybook/react-vite';
import { Activity, DollarSign, Users } from 'lucide-react';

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
