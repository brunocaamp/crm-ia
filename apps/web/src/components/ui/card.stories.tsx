import type { Meta, StoryObj } from '@storybook/react-vite';

import { Button } from './button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from './card';

const meta = {
  title: 'UI/Card',
  component: Card,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
} satisfies Meta<typeof Card>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <Card className="w-80">
      <CardHeader>
        <CardTitle>Campanha de verao</CardTitle>
        <CardDescription>Resumo do desempenho no ultimo periodo.</CardDescription>
      </CardHeader>
      <CardContent className="text-sm text-muted-foreground">
        Alcance, cliques e conversoes consolidados por canal.
      </CardContent>
      <CardFooter className="justify-end gap-2">
        <Button variant="ghost">Cancelar</Button>
        <Button>Abrir</Button>
      </CardFooter>
    </Card>
  ),
};
