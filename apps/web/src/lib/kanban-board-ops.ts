import type { BoardDetail, Card } from './kanban-types';

// Operacoes PURAS de reordenacao de board no cliente (F3-T2), compartilhadas
// pelos tres caminhos de "mover" — teclado, drag-and-drop e o seletor de coluna
// da visao Lista. O servidor e a fonte de verdade (reindexa e emite o evento);
// isto e so o estado otimista imediato, reconciliado depois pelo refetch.

export interface CardLocation {
  columnIndex: number;
  cardIndex: number;
}

export function locateCard(
  board: BoardDetail,
  cardId: string,
): CardLocation | null {
  for (let columnIndex = 0; columnIndex < board.columns.length; columnIndex++) {
    const cardIndex = board.columns[columnIndex].cards.findIndex(
      (c) => c.id === cardId,
    );
    if (cardIndex !== -1) {
      return { columnIndex, cardIndex };
    }
  }
  return null;
}

function renumber(cards: Card[], columnId: string): Card[] {
  return cards.map((card, index) => ({
    ...card,
    columnId,
    position: index,
  }));
}

/**
 * Devolve um NOVO board com o card movido para `toColumnId` no indice `toIndex`
 * (clamp em [0, n]). As posicoes das colunas de origem e destino sao renumeradas
 * 0..n — o mesmo contrato do reindex do backend, para que o estado otimista bata
 * com o que o servidor vai persistir. No-op (retorna o mesmo board) se o card ou
 * a coluna nao existem.
 */
export function moveCardInBoard(
  board: BoardDetail,
  cardId: string,
  toColumnId: string,
  toIndex: number,
): BoardDetail {
  const from = locateCard(board, cardId);
  const toColumnIndex = board.columns.findIndex((c) => c.id === toColumnId);
  if (!from || toColumnIndex === -1) {
    return board;
  }

  const card = board.columns[from.columnIndex].cards[from.cardIndex];
  const columns = board.columns.map((column) => ({
    ...column,
    cards: [...column.cards],
  }));

  // Remove da origem.
  columns[from.columnIndex].cards.splice(from.cardIndex, 1);

  // Insere no destino (clamp). Se origem == destino, o array ja perdeu o card,
  // entao o comprimento usado no clamp e o correto.
  const target = columns[toColumnIndex];
  const clamped = Math.max(0, Math.min(toIndex, target.cards.length));
  target.cards.splice(clamped, 0, card);

  columns[from.columnIndex].cards = renumber(
    columns[from.columnIndex].cards,
    columns[from.columnIndex].id,
  );
  columns[toColumnIndex].cards = renumber(target.cards, target.id);

  return { ...board, columns };
}
