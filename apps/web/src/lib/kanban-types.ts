// Tipos do modulo Kanban (F3-T2). Sem `server-only`/`use server`: Server
// Components/Actions e client components importam daqui. Espelham o payload do
// apps/api (F3-T1): datas sao strings ISO; `assignee_id`/`due_date` sao nullable.

export type CardPriority = 'low' | 'medium' | 'high' | 'urgent';

export const CARD_PRIORITIES: readonly CardPriority[] = [
  'low',
  'medium',
  'high',
  'urgent',
];

export interface Card {
  id: string;
  boardId: string;
  columnId: string;
  title: string;
  description: string | null;
  assigneeId: string | null;
  dueDate: string | null;
  priority: CardPriority;
  labels: string[];
  position: number;
  createdBy: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface Column {
  id: string;
  boardId: string;
  name: string;
  position: number;
  cards: Card[];
}

export interface BoardSummary {
  id: string;
  name: string;
  description: string | null;
  projectId: string | null;
}

export interface BoardDetail extends BoardSummary {
  columns: Column[];
}

export interface Member {
  userId: string;
  name: string;
  email: string;
  role: string;
}

// Evento que chega pelo SSE (projecao compacta do KanbanRealtimeService). So
// carrega ids — o cliente refetch o board para obter o estado completo.
export interface KanbanRealtimeEvent {
  type: string;
  eventId: string;
  payload: { boardId?: string } & Record<string, unknown>;
}
