import { describe, expect, it } from 'vitest';

import { locateCard, moveCardInBoard } from './kanban-board-ops';
import type { BoardDetail, Card } from './kanban-types';

function card(id: string, columnId: string, position: number): Card {
  return {
    id,
    boardId: 'b1',
    columnId,
    title: id,
    description: null,
    assigneeId: null,
    dueDate: null,
    priority: 'medium',
    labels: [],
    position,
    createdBy: null,
  };
}

function board(): BoardDetail {
  return {
    id: 'b1',
    name: 'Board',
    description: null,
    projectId: null,
    columns: [
      {
        id: 'todo',
        boardId: 'b1',
        name: 'To Do',
        position: 0,
        cards: [card('a', 'todo', 0), card('b', 'todo', 1), card('c', 'todo', 2)],
      },
      {
        id: 'done',
        boardId: 'b1',
        name: 'Done',
        position: 1,
        cards: [card('x', 'done', 0)],
      },
    ],
  };
}

function order(b: BoardDetail, columnId: string): string[] {
  return b.columns.find((c) => c.id === columnId)!.cards.map((c) => c.id);
}

describe('kanban-board-ops', () => {
  it('locateCard acha coluna e indice', () => {
    expect(locateCard(board(), 'b')).toEqual({ columnIndex: 0, cardIndex: 1 });
    expect(locateCard(board(), 'x')).toEqual({ columnIndex: 1, cardIndex: 0 });
    expect(locateCard(board(), 'missing')).toBeNull();
  });

  it('move para baixo dentro da coluna e renumera', () => {
    const next = moveCardInBoard(board(), 'a', 'todo', 1);
    expect(order(next, 'todo')).toEqual(['b', 'a', 'c']);
    // posicoes contiguas 0..n
    expect(next.columns[0].cards.map((c) => c.position)).toEqual([0, 1, 2]);
  });

  it('move para outra coluna e fecha o buraco na origem', () => {
    const next = moveCardInBoard(board(), 'b', 'done', 0);
    expect(order(next, 'todo')).toEqual(['a', 'c']);
    expect(order(next, 'done')).toEqual(['b', 'x']);
    // o card adotou a coluna destino e as duas colunas foram renumeradas
    const moved = next.columns[1].cards.find((c) => c.id === 'b')!;
    expect(moved.columnId).toBe('done');
    expect(moved.position).toBe(0);
    expect(next.columns[0].cards.map((c) => c.position)).toEqual([0, 1]);
  });

  it('faz clamp do indice alvo ao tamanho da coluna', () => {
    const next = moveCardInBoard(board(), 'x', 'todo', 99);
    expect(order(next, 'todo')).toEqual(['a', 'b', 'c', 'x']);
  });

  it('no-op quando o card ou a coluna nao existem', () => {
    const b = board();
    expect(moveCardInBoard(b, 'missing', 'todo', 0)).toBe(b);
    expect(moveCardInBoard(b, 'a', 'missing', 0)).toBe(b);
  });
});
