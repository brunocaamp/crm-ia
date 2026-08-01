import { Plus } from 'lucide-react';
import * as React from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { BoardDetail } from '@/lib/kanban-types';
import { filterCards, type CardFilters } from '@/lib/kanban-filter';
import { KanbanColumn } from './kanban-column';
import type { MoveCommand } from './kanban-card';

interface KanbanBoardProps {
  board: BoardDetail;
  filters: CardFilters;
  now: number;
  grabbedCardId: string | null;
  canManageStructure: boolean;
  assigneeName: (id: string | null) => string | null;
  onCommand: (cardId: string, command: MoveCommand) => void;
  onEditCard: (cardId: string) => void;
  onDragStart: (cardId: string) => void;
  onDragEnd: () => void;
  onDropCard: (toColumnId: string) => void;
  onAddCard: (columnId: string, title: string) => void;
  onAddColumn: (name: string) => void;
}

// A grade do Kanban: colunas lado a lado com rolagem horizontal. As colunas
// recebem os cards JA filtrados (a mesma funcao pura da Lista); a logica de mover
// opera sobre o board completo no workspace (indices reais), nao sobre o filtrado.
export function KanbanBoard({
  board,
  filters,
  now,
  grabbedCardId,
  canManageStructure,
  assigneeName,
  onCommand,
  onEditCard,
  onDragStart,
  onDragEnd,
  onDropCard,
  onAddCard,
  onAddColumn,
}: KanbanBoardProps) {
  const [newColumn, setNewColumn] = React.useState('');
  const [adding, setAdding] = React.useState(false);

  const submitColumn = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = newColumn.trim();
    if (!trimmed) return;
    onAddColumn(trimmed);
    setNewColumn('');
    setAdding(false);
  };

  return (
    <div className="flex items-start gap-4 overflow-x-auto pb-4">
      {board.columns.map((column) => (
        <KanbanColumn
          key={column.id}
          column={column}
          cards={filterCards(column.cards, filters, now)}
          grabbedCardId={grabbedCardId}
          assigneeName={assigneeName}
          onCommand={onCommand}
          onEditCard={onEditCard}
          onDragStart={onDragStart}
          onDragEnd={onDragEnd}
          onDropCard={onDropCard}
          onAddCard={onAddCard}
        />
      ))}

      {canManageStructure ? (
        <div className="w-72 shrink-0">
          {adding ? (
            <form
              onSubmit={submitColumn}
              className="flex flex-col gap-2 rounded-xl border border-dashed border-border p-3"
            >
              <Input
                autoFocus
                value={newColumn}
                onChange={(e) => setNewColumn(e.target.value)}
                placeholder="Nome da coluna"
                aria-label="Nome da nova coluna"
              />
              <div className="flex gap-2">
                <Button type="submit" size="sm">
                  Adicionar
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setAdding(false);
                    setNewColumn('');
                  }}
                >
                  Cancelar
                </Button>
              </div>
            </form>
          ) : (
            <Button
              type="button"
              variant="outline"
              className="w-full justify-start"
              onClick={() => setAdding(true)}
            >
              <Plus className="size-4" aria-hidden="true" />
              Nova coluna
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}
