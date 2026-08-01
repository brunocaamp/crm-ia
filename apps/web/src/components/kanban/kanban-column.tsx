import { Plus } from 'lucide-react';
import * as React from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import type { Card, Column } from '@/lib/kanban-types';
import { KanbanCard, type MoveCommand } from './kanban-card';

interface KanbanColumnProps {
  column: Column;
  /** Cards ja filtrados a exibir (a fonte da verdade da ordem e o board). */
  cards: Card[];
  grabbedCardId: string | null;
  assigneeName: (id: string | null) => string | null;
  onCommand: (cardId: string, command: MoveCommand) => void;
  onEditCard: (cardId: string) => void;
  onDragStart: (cardId: string) => void;
  onDragEnd: () => void;
  onDropCard: (toColumnId: string) => void;
  onAddCard: (columnId: string, title: string) => void;
}

// Coluna (estagio) do board. Zona de drop do DnD: soltar na coluna move o card
// para o fim dela (o posicionamento fino fica no teclado, que e o caminho preciso
// e testavel). Quick-add de card no rodape (Role.USER — qualquer membro).
export function KanbanColumn({
  column,
  cards,
  grabbedCardId,
  assigneeName,
  onCommand,
  onEditCard,
  onDragStart,
  onDragEnd,
  onDropCard,
  onAddCard,
}: KanbanColumnProps) {
  const [title, setTitle] = React.useState('');
  const [dragOver, setDragOver] = React.useState(false);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) return;
    onAddCard(column.id, trimmed);
    setTitle('');
  };

  return (
    <section
      aria-label={`Coluna ${column.name}`}
      className="flex w-72 shrink-0 flex-col gap-3 rounded-xl bg-muted/40 p-3"
    >
      <header className="flex items-center justify-between gap-2 px-1">
        <h2 className="text-sm font-semibold text-foreground">{column.name}</h2>
        <span
          className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
          aria-label={`${cards.length} cards`}
        >
          {cards.length}
        </span>
      </header>

      <ul
        role="list"
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          if (!dragOver) setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          onDropCard(column.id);
        }}
        className={cn(
          'flex min-h-16 flex-col gap-2 rounded-lg p-1 transition-colors',
          dragOver && 'bg-primary/5 ring-2 ring-primary/30 ring-inset',
        )}
      >
        {cards.length === 0 ? (
          <li className="px-2 py-3 text-center text-xs text-muted-foreground">
            Sem tarefas
          </li>
        ) : (
          cards.map((card) => (
            <KanbanCard
              key={card.id}
              card={card}
              assigneeName={assigneeName(card.assigneeId)}
              grabbed={grabbedCardId === card.id}
              onCommand={onCommand}
              onEdit={onEditCard}
              onDragStart={onDragStart}
              onDragEnd={onDragEnd}
            />
          ))
        )}
      </ul>

      <form onSubmit={submit} className="flex gap-2 px-1">
        <Input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Nova tarefa"
          aria-label={`Nova tarefa em ${column.name}`}
        />
        <Button type="submit" size="icon" variant="outline" aria-label="Adicionar tarefa">
          <Plus className="size-4" aria-hidden="true" />
        </Button>
      </form>
    </section>
  );
}
