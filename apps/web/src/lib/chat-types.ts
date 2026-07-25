// Tipos compartilhados do modulo IA (F1-T7). Sem `server-only` nem `use server`:
// tanto os Server Components/Actions quanto os client components importam daqui.

export type MessageRole = 'system' | 'user' | 'assistant';

export interface ChatMessage {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  model?: string | null;
  provider?: string | null;
  createdAt?: string;
}

export interface Conversation {
  id: string;
  projectId: string;
  title: string | null;
  model: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface Project {
  id: string;
  name: string;
  folderId: string | null;
}

export interface Folder {
  id: string;
  name: string;
  parentId: string | null;
}

export interface ModelInfo {
  id: string;
  providers: string[];
  available: boolean;
}

export interface ModelsResponse {
  data: ModelInfo[];
  /** tier ("fast"/"balanced"/"deep") -> lista de modelos canonicos. */
  tiers: Record<string, string[]>;
}

export interface McpServer {
  id: string;
  url: string;
  scopes: string[];
  authorized: boolean;
}

export interface MemoryConsent {
  optedIn: boolean;
}

// Contexto agregado de um projeto para o painel lateral: ferramentas/MCP
// conectadas + estado da memoria de longo prazo (opt-in).
export interface ProjectContext {
  mcpServers: McpServer[];
  memory: MemoryConsent;
}

// Tiers conhecidos, na ordem de exibicao. Rotulos amigaveis em PT-BR; o valor
// enviado ao gateway e a chave (mesmo vocabulario de routing.py).
export const MODEL_TIERS: ReadonlyArray<{ value: string; label: string; hint: string }> = [
  { value: 'fast', label: 'Rapido', hint: 'Baixa latencia e custo' },
  { value: 'balanced', label: 'Equilibrado', hint: 'Custo x capacidade' },
  { value: 'deep', label: 'Profundo', hint: 'Capacidade maxima' },
];
