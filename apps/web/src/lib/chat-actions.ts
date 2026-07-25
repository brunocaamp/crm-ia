'use server';

import { apiFetch } from './api';
import type {
  ChatMessage,
  Conversation,
  McpServer,
  MemoryConsent,
  ModelsResponse,
  ProjectContext,
} from './chat-types';

// Camada de dados do modulo IA (F1-T7). Server Actions: rodam no servidor Next,
// anexam o Bearer do cookie httpOnly via apiFetch e falam com o BFF (NestJS).
// O browser nunca fala direto com o apps/api. Mutacoes (criar conversa, trocar
// modelo) e leituras nao-stream vivem aqui; o streaming fica no Route Handler.

export async function listConversationsAction(projectId: string): Promise<Conversation[]> {
  const res = await apiFetch<Conversation[]>(`/projects/${projectId}/conversations`);
  return res.ok && res.data ? res.data : [];
}

export async function createConversationAction(
  projectId: string,
  input: { title?: string; model?: string } = {},
): Promise<Conversation | null> {
  const res = await apiFetch<Conversation>(`/projects/${projectId}/conversations`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.ok ? res.data : null;
}

// Persiste o modelo escolhido na conversa (PATCH) — e o que faz "trocar de
// modelo" sobreviver a um reload. Retorna a conversa atualizada.
export async function updateConversationModelAction(
  projectId: string,
  conversationId: string,
  model: string,
): Promise<Conversation | null> {
  const res = await apiFetch<Conversation>(
    `/projects/${projectId}/conversations/${conversationId}`,
    { method: 'PATCH', body: JSON.stringify({ model }) },
  );
  return res.ok ? res.data : null;
}

export async function listMessagesAction(
  projectId: string,
  conversationId: string,
): Promise<ChatMessage[]> {
  const res = await apiFetch<ChatMessage[]>(
    `/projects/${projectId}/conversations/${conversationId}/messages`,
  );
  return res.ok && res.data ? res.data : [];
}

// Agrega o contexto do projeto para o painel lateral: ferramentas/MCP
// conectadas + estado da memoria (opt-in). Degrada gracioso: cada peca que
// falhar vira default vazio, o painel ainda renderiza.
export async function getProjectContextAction(projectId: string): Promise<ProjectContext> {
  const [mcpRes, consentRes] = await Promise.all([
    apiFetch<{ data: McpServer[] }>(`/ai/mcp/servers`),
    apiFetch<MemoryConsent>(`/projects/${projectId}/memory/consent`),
  ]);
  return {
    mcpServers: mcpRes.ok && mcpRes.data ? mcpRes.data.data : [],
    memory: { optedIn: Boolean(consentRes.ok && consentRes.data?.optedIn) },
  };
}

export async function listModelsAction(): Promise<ModelsResponse> {
  const res = await apiFetch<ModelsResponse>(`/ai/models`);
  return res.ok && res.data ? res.data : { data: [], tiers: {} };
}
