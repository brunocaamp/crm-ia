import { describe, expect, it } from 'vitest';

import {
  extractLabels,
  filterCards,
  hasActiveFilter,
  DEFAULT_FILTERS,
  type CardFilters,
} from './kanban-filter';
import type { Card } from './kanban-types';

const NOW = Date.parse('2026-07-31T12:00:00.000Z');

function card(overrides: Partial<Card>): Card {
  return {
    id: overrides.id ?? 'c1',
    boardId: 'b1',
    columnId: 'col1',
    title: 'Tarefa',
    description: null,
    assigneeId: null,
    dueDate: null,
    priority: 'medium',
    labels: [],
    position: 0,
    createdBy: null,
    ...overrides,
  };
}

function filters(overrides: Partial<CardFilters> = {}): CardFilters {
  return { ...DEFAULT_FILTERS, ...overrides };
}

describe('kanban-filter', () => {
  describe('filterCards — responsavel', () => {
    const cards = [
      card({ id: 'a', assigneeId: 'u1' }),
      card({ id: 'b', assigneeId: 'u2' }),
      card({ id: 'c', assigneeId: null }),
    ];

    it('all passa tudo', () => {
      expect(filterCards(cards, filters(), NOW).map((c) => c.id)).toEqual([
        'a',
        'b',
        'c',
      ]);
    });

    it('um usuario recorta so os dele', () => {
      expect(
        filterCards(cards, filters({ assignee: 'u1' }), NOW).map((c) => c.id),
      ).toEqual(['a']);
    });

    it('unassigned pega so os sem responsavel', () => {
      expect(
        filterCards(cards, filters({ assignee: 'unassigned' }), NOW).map(
          (c) => c.id,
        ),
      ).toEqual(['c']);
    });
  });

  describe('filterCards — prazo', () => {
    const cards = [
      card({ id: 'overdue', dueDate: '2026-07-01T00:00:00.000Z' }),
      card({ id: 'week', dueDate: '2026-08-02T00:00:00.000Z' }),
      card({ id: 'far', dueDate: '2026-09-01T00:00:00.000Z' }),
      card({ id: 'none', dueDate: null }),
    ];

    it('overdue = vencidos (antes de agora)', () => {
      expect(
        filterCards(cards, filters({ due: 'overdue' }), NOW).map((c) => c.id),
      ).toEqual(['overdue']);
    });

    it('week = proximos 7 dias, sem os vencidos', () => {
      expect(
        filterCards(cards, filters({ due: 'week' }), NOW).map((c) => c.id),
      ).toEqual(['week']);
    });

    it('has_due = qualquer prazo (exclui sem prazo)', () => {
      expect(
        filterCards(cards, filters({ due: 'has_due' }), NOW).map((c) => c.id),
      ).toEqual(['overdue', 'week', 'far']);
    });

    it('no_due = so os sem prazo', () => {
      expect(
        filterCards(cards, filters({ due: 'no_due' }), NOW).map((c) => c.id),
      ).toEqual(['none']);
    });
  });

  describe('filterCards — etiqueta e combinacao', () => {
    it('filtra por label', () => {
      const cards = [
        card({ id: 'a', labels: ['bug', 'urgente'] }),
        card({ id: 'b', labels: ['feature'] }),
      ];
      expect(
        filterCards(cards, filters({ label: 'bug' }), NOW).map((c) => c.id),
      ).toEqual(['a']);
    });

    it('os tres filtros sao E logico', () => {
      const cards = [
        card({ id: 'match', assigneeId: 'u1', labels: ['bug'], dueDate: '2026-07-01T00:00:00.000Z' }),
        card({ id: 'wrong-user', assigneeId: 'u2', labels: ['bug'], dueDate: '2026-07-01T00:00:00.000Z' }),
        card({ id: 'wrong-label', assigneeId: 'u1', labels: ['x'], dueDate: '2026-07-01T00:00:00.000Z' }),
        card({ id: 'not-overdue', assigneeId: 'u1', labels: ['bug'], dueDate: null }),
      ];
      const result = filterCards(
        cards,
        filters({ assignee: 'u1', label: 'bug', due: 'overdue' }),
        NOW,
      );
      expect(result.map((c) => c.id)).toEqual(['match']);
    });
  });

  it('extractLabels devolve uniao ordenada e sem repeticao', () => {
    const cards = [
      card({ labels: ['urgente', 'bug'] }),
      card({ labels: ['bug', 'feature'] }),
      card({ labels: [] }),
    ];
    expect(extractLabels(cards)).toEqual(['bug', 'feature', 'urgente']);
  });

  it('hasActiveFilter distingue default de filtro ligado', () => {
    expect(hasActiveFilter(filters())).toBe(false);
    expect(hasActiveFilter(filters({ assignee: 'u1' }))).toBe(true);
    expect(hasActiveFilter(filters({ due: 'overdue' }))).toBe(true);
    expect(hasActiveFilter(filters({ label: 'bug' }))).toBe(true);
  });
});
