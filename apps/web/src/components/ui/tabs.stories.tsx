import type { Meta, StoryObj } from '@storybook/react-vite';

import { Tabs, TabsContent, TabsList, TabsTrigger } from './tabs';

const meta = {
  title: 'UI/Tabs',
  component: Tabs,
  parameters: { layout: 'padded' },
  tags: ['autodocs'],
} satisfies Meta<typeof Tabs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <Tabs defaultValue="overview" className="w-[28rem] max-w-full">
      <TabsList>
        <TabsTrigger value="overview">Visao geral</TabsTrigger>
        <TabsTrigger value="activity">Atividade</TabsTrigger>
        <TabsTrigger value="settings" disabled>
          Config
        </TabsTrigger>
      </TabsList>
      <TabsContent value="overview" className="text-sm text-muted-foreground">
        Metricas consolidadas do projeto.
      </TabsContent>
      <TabsContent value="activity" className="text-sm text-muted-foreground">
        Ultimas acoes e eventos do time.
      </TabsContent>
      <TabsContent value="settings" className="text-sm text-muted-foreground">
        Configuracoes do projeto.
      </TabsContent>
    </Tabs>
  ),
};
