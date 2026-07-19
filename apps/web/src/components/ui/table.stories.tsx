import type { Meta, StoryObj } from '@storybook/react-vite';

import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from './table';

const meta = {
  title: 'UI/Table',
  component: Table,
  parameters: { layout: 'padded' },
  tags: ['autodocs'],
} satisfies Meta<typeof Table>;

export default meta;
type Story = StoryObj<typeof meta>;

const rows = [
  { name: 'Campanha A', channel: 'Meta Ads', status: 'Ativa', spend: 'R$ 3.200' },
  { name: 'Campanha B', channel: 'Google', status: 'Pausada', spend: 'R$ 1.150' },
  { name: 'Campanha C', channel: 'TikTok', status: 'Ativa', spend: 'R$ 980' },
];

export const Default: Story = {
  render: () => (
    <Table>
      <TableCaption>Campanhas ativas no periodo.</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead>Nome</TableHead>
          <TableHead>Canal</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Investimento</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row, index) => (
          <TableRow key={row.name} data-state={index === 1 ? 'selected' : undefined}>
            <TableCell className="font-medium text-foreground">{row.name}</TableCell>
            <TableCell>{row.channel}</TableCell>
            <TableCell>{row.status}</TableCell>
            <TableCell>{row.spend}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  ),
};
