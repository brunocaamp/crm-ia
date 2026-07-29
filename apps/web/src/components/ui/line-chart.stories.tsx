import type { Meta, StoryObj } from '@storybook/react-vite';

import { LineChart } from './line-chart';

const series = [
  { label: '01/06', value: 1240 },
  { label: '02/06', value: 1380 },
  { label: '03/06', value: 980 },
  { label: '04/06', value: 1620 },
  { label: '05/06', value: 1710 },
  { label: '06/06', value: 1490 },
  { label: '07/06', value: 1880 },
];

const meta = {
  title: 'UI/LineChart',
  component: LineChart,
  parameters: { layout: 'padded' },
  tags: ['autodocs'],
  args: {
    title: 'Investimento por dia',
    valueLabel: 'Investimento',
    points: series,
  },
} satisfies Meta<typeof LineChart>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

// Dia sem dado quebra a linha em vez de puxa-la para zero — zero e um numero,
// ausencia nao e.
export const WithGap: Story = {
  args: {
    points: [
      { label: '01/06', value: 1240 },
      { label: '02/06', value: 1380 },
      { label: '03/06', value: null },
      { label: '04/06', value: 1620 },
      { label: '05/06', value: 1710 },
    ],
  },
};

export const Flat: Story = {
  args: {
    points: series.map((point) => ({ ...point, value: 1000 })),
  },
};

export const Loading: Story = { args: { loading: true } };

export const Empty: Story = {
  args: { points: series.map((point) => ({ ...point, value: null })) },
};
