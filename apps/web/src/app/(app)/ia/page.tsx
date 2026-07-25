import { ChatWorkspace } from '@/components/ia/chat-workspace';
import { ModulePlaceholder } from '@/components/shell/module-placeholder';
import { apiFetch } from '@/lib/api';
import { listModelsAction } from '@/lib/chat-actions';
import type { Folder, Project } from '@/lib/chat-types';

// Server Component do modulo IA. Busca o catalogo (projetos/pastas/modelos) do
// BFF server-side e monta o workspace client. Escopo de tenant vem da sessao
// (cookie); o projeto e escolhido dentro do workspace. Sem projeto ainda, mostra
// um placeholder orientando a criar um em Dados/Automacoes.
export default async function IaPage() {
  const [projectsRes, foldersRes, models] = await Promise.all([
    apiFetch<Project[]>('/projects'),
    apiFetch<Folder[]>('/folders'),
    listModelsAction(),
  ]);

  const projects = projectsRes.ok && projectsRes.data ? projectsRes.data : [];
  const folders = foldersRes.ok && foldersRes.data ? foldersRes.data : [];

  if (projects.length === 0) {
    return (
      <ModulePlaceholder
        title="IA"
        description="Crie um projeto para comecar a conversar com a IA (chat multi-modelo, memoria e MCP)."
      />
    );
  }

  return (
    <ChatWorkspace
      projects={projects}
      folders={folders}
      models={models}
      initialProjectId={projects[0].id}
    />
  );
}
