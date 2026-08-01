import type { Card } from './kanban-types';

// Filtros do Kanban (F3-T2) — modulo PURO, sem React/server-only, testavel sem
// browser. A UI so escolhe os valores; a regra de quais cards passam mora aqui,
// com fonte unica para a visao Kanban e a visao Lista (senao as duas poderiam
// divergir sobre o que "vencido" significa).

export type AssigneeFilter = string; // 'all' | 'unassigned' | userId
export type DueFilter = 'all' | 'overdue' | 'week' | 'has_due' | 'no_due';
export type LabelFilter = string; // 'all' | label

export interface CardFilters {
  assignee: AssigneeFilter;
  due: DueFilter;
  label: LabelFilter;
}

export const DEFAULT_FILTERS: CardFilters = {
  assignee: 'all',
  due: 'all',
  label: 'all',
};

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

// Rotulos PT-BR das faixas de prazo, na ordem de exibicao. Valor = chave enviada
// ao filtro (deterministica), como o padrao de MODEL_TIERS.
export const DUE_FILTERS: ReadonlyArray<{ value: DueFilter; label: string }> = [
  { value: 'all', label: 'Qualquer prazo' },
  { value: 'overdue', label: 'Vencidos' },
  { value: 'week', label: 'Proximos 7 dias' },
  { value: 'has_due', label: 'Com prazo' },
  { value: 'no_due', label: 'Sem prazo' },
];

function matchesAssignee(card: Card, assignee: AssigneeFilter): boolean {
  if (assignee === 'all') return true;
  if (assignee === 'unassigned') return card.assigneeId === null;
  return card.assigneeId === assignee;
}

function matchesDue(card: Card, due: DueFilter, now: number): boolean {
  if (due === 'all') return true;
  if (due === 'no_due') return card.dueDate === null;
  if (card.dueDate === null) return false;
  if (due === 'has_due') return true;
  const at = new Date(card.dueDate).getTime();
  if (Number.isNaN(at)) return false;
  if (due === 'overdue') return at < now;
  // 'week': vence de agora ate 7 dias a frente (nao inclui os ja vencidos).
  return at >= now && at <= now + WEEK_MS;
}

function matchesLabel(card: Card, label: LabelFilter): boolean {
  if (label === 'all') return true;
  return card.labels.includes(label);
}

/** Aplica os tres filtros (E logico). `now` injetado para determinismo. */
export function filterCards(
  cards: Card[],
  filters: CardFilters,
  now: number = Date.now(),
): Card[] {
  return cards.filter(
    (card) =>
      matchesAssignee(card, filters.assignee) &&
      matchesDue(card, filters.due, now) &&
      matchesLabel(card, filters.label),
  );
}

/** Uniao ordenada das labels presentes nos cards — alimenta o seletor de label. */
export function extractLabels(cards: Card[]): string[] {
  const set = new Set<string>();
  for (const card of cards) {
    for (const label of card.labels) set.add(label);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

/** Ha algum filtro ativo? (para mostrar "limpar filtros" / contagem). */
export function hasActiveFilter(filters: CardFilters): boolean {
  return (
    filters.assignee !== 'all' ||
    filters.due !== 'all' ||
    filters.label !== 'all'
  );
}
