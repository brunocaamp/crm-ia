import { Activity, DollarSign, Users } from 'lucide-react';

import { Alert } from '@/components/ui/alert';
import { KpiCard } from '@/components/ui/kpi-card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const campaigns = [
  { name: 'Campanha de verao', channel: 'Meta Ads', status: 'Ativa', spend: 'R$ 3.200' },
  { name: 'Retargeting Q3', channel: 'Google', status: 'Pausada', spend: 'R$ 1.150' },
  { name: 'Lancamento app', channel: 'TikTok', status: 'Ativa', spend: 'R$ 980' },
];

export default function DashboardPage() {
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="font-heading text-2xl font-semibold tracking-tight">Dashboard</h1>
        <p className="text-sm text-muted-foreground">
          Visao geral das campanhas de marketing e trafego.
        </p>
      </div>

      <section className="grid grid-cols-1 gap-4 sm:grid-cols-3">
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
      </section>

      <Tabs defaultValue="campaigns">
        <TabsList>
          <TabsTrigger value="campaigns">Campanhas</TabsTrigger>
          <TabsTrigger value="alerts">Alertas</TabsTrigger>
        </TabsList>

        <TabsContent value="campaigns" className="rounded-xl border border-border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Nome</TableHead>
                <TableHead>Canal</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Investimento</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {campaigns.map((campaign, index) => (
                <TableRow key={campaign.name} data-state={index === 1 ? 'selected' : undefined}>
                  <TableCell className="font-medium text-foreground">{campaign.name}</TableCell>
                  <TableCell>{campaign.channel}</TableCell>
                  <TableCell>{campaign.status}</TableCell>
                  <TableCell>{campaign.spend}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TabsContent>

        <TabsContent value="alerts" className="flex flex-col gap-3">
          <Alert variant="success" title="Automacao publicada">
            A jornada de boas-vindas esta ativa e rodando.
          </Alert>
          <Alert variant="warning" title="Limite proximo">
            Voce usou 90% da cota de mensagens do plano atual.
          </Alert>
        </TabsContent>
      </Tabs>
    </div>
  );
}
