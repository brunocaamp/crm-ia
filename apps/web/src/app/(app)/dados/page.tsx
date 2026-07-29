import { DashboardWorkspace } from '@/components/dados/dashboard-workspace';
import { ModulePlaceholder } from '@/components/shell/module-placeholder';
import { apiFetch } from '@/lib/api';
import type { Project } from '@/lib/chat-types';
import type { ResolvedMetric } from '@/lib/dashboard-types';

// Server Component do modulo de dados (F2-T9). Busca o catalogo de metricas e
// os projetos server-side (o catalogo e estatico por deploy: rotulo, unidade e
// avisos de cada metrica vem dele, nunca de tabela paralela no front). O escopo
// de tenant vem da sessao; o projeto e escolhido dentro do workspace.
export default async function DadosPage() {
  const [projectsRes, catalogRes] = await Promise.all([
    apiFetch<Project[]>('/projects'),
    apiFetch<{ metrics: ResolvedMetric[] }>('/metrics/catalog'),
  ]);

  const projects = projectsRes.ok && projectsRes.data ? projectsRes.data : [];
  const catalog = catalogRes.ok && catalogRes.data ? catalogRes.data.metrics : [];

  if (projects.length === 0) {
    return (
      <ModulePlaceholder
        title="Dados"
        description="Crie um projeto e vincule suas contas de midia para ver os dashboards de trafego pago e organico."
      />
    );
  }

  return (
    <DashboardWorkspace projects={projects} catalog={catalog} initialProjectId={projects[0].id} />
  );
}
