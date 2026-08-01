'use server';

import { apiFetch } from './api';
import type {
  BoardDetail,
  BoardSummary,
  Card,
  CardPriority,
  Column,
  Member,
} from './kanban-types';

// Camada de dados do modulo Kanban (F3-T2). Server Actions: rodam no servidor
// Next, anexam o Bearer do cookie httpOnly via apiFetch e falam com o BFF
// (NestJS). O browser nunca fala direto com o apps/api (F0-T8). O realtime
// (server->cliente) passa pelo Route Handler /kanban/stream, nao por aqui.

export async function listBoardsAction(): Promise<BoardSummary[]> {
  const res = await apiFetch<BoardSummary[]>('/boards');
  return res.ok && res.data ? res.data : [];
}

export async function getBoardAction(boardId: string): Promise<BoardDetail | null> {
  const res = await apiFetch<BoardDetail>(`/boards/${boardId}`);
  return res.ok ? res.data : null;
}

export async function listMembersAction(): Promise<Member[]> {
  const res = await apiFetch<Member[]>('/tenants/current/members');
  return res.ok && res.data ? res.data : [];
}

export async function createBoardAction(input: {
  name: string;
  description?: string;
  projectId?: string;
}): Promise<BoardSummary | null> {
  const res = await apiFetch<BoardSummary>('/boards', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.ok ? res.data : null;
}

export async function createColumnAction(
  boardId: string,
  name: string,
): Promise<Column | null> {
  const res = await apiFetch<Column>(`/boards/${boardId}/columns`, {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
  return res.ok ? res.data : null;
}

export interface CardInput {
  columnId: string;
  title: string;
  description?: string | null;
  assigneeId?: string | null;
  dueDate?: string | null;
  priority?: CardPriority;
  labels?: string[];
}

export async function createCardAction(
  boardId: string,
  input: CardInput,
): Promise<Card | null> {
  const res = await apiFetch<Card>(`/boards/${boardId}/cards`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.ok ? res.data : null;
}

export async function updateCardAction(
  boardId: string,
  cardId: string,
  patch: Partial<Omit<CardInput, 'columnId'>>,
): Promise<Card | null> {
  const res = await apiFetch<Card>(`/boards/${boardId}/cards/${cardId}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  return res.ok ? res.data : null;
}

// Persiste a nova posicao/coluna. O backend reindexa a ordem (0..n) e emite
// kanban.card.moved — e o que faz a mudanca refletir nas outras sessoes.
export async function moveCardAction(
  boardId: string,
  cardId: string,
  target: { columnId: string; position: number },
): Promise<Card | null> {
  const res = await apiFetch<Card>(`/boards/${boardId}/cards/${cardId}/move`, {
    method: 'POST',
    body: JSON.stringify(target),
  });
  return res.ok ? res.data : null;
}

export async function deleteCardAction(
  boardId: string,
  cardId: string,
): Promise<boolean> {
  const res = await apiFetch<null>(`/boards/${boardId}/cards/${cardId}`, {
    method: 'DELETE',
  });
  return res.ok;
}
