import { GripVertical } from 'lucide-react';
import * as React from 'react';

import { cn } from '@/lib/utils';
import type { Card } from '@/lib/kanban-types';
import {
  AssigneeChip,
  DueChip,
  LabelChip,
  PriorityChip,
} from './card-chips';

export type MoveCommand = 'toggle' | 'up' | 'down' | 'left' | 'right' | 'cancel';

interface KanbanCardProps {
  card: Card;
  assigneeName: string | null;
  grabbed: boolean;
  onCommand: (cardId: string, command: MoveCommand) => void;
  onEdit: (cardId: string) => void;
  onDragStart: (cardId: string) => void;
  onDragEnd: () => void;
}

// Um card (tarefa). Dois botoes reais, sem aninhar interativos: o "grip" e a
// alca de MOVER por teclado (Enter pega/solta, setas movem, Esc cancela) e o
// titulo abre o editor. Mouse: HTML5 nativo (draggable) — nao testado em jsdom
// (mesma nota do line-chart da F2-T9). Ambos os caminhos chamam o mesmo move do
// workspace.
export function KanbanCard({
  card,
  assigneeName,
  grabbed,
  onCommand,
  onEdit,
  onDragStart,
  onDragEnd,
}: KanbanCardProps) {
  const handleKeyDown = (event: React.KeyboardEvent) => {
    switch (event.key) {
      case 'Enter':
      case ' ':
        event.preventDefault();
        onCommand(card.id, 'toggle');
        break;
      case 'ArrowUp':
        event.preventDefault();
        onCommand(card.id, 'up');
        break;
      case 'ArrowDown':
        event.preventDefault();
        onCommand(card.id, 'down');
        break;
      case 'ArrowLeft':
        event.preventDefault();
        onCommand(card.id, 'left');
        break;
      case 'ArrowRight':
        event.preventDefault();
        onCommand(card.id, 'right');
        break;
      case 'Escape':
        if (grabbed) {
          event.preventDefault();
          onCommand(card.id, 'cancel');
        }
        break;
    }
  };

  return (
    <li
      data-card-id={card.id}
      draggable={!grabbed}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', card.id);
        onDragStart(card.id);
      }}
      onDragEnd={onDragEnd}
      className={cn(
        'flex flex-col gap-2 rounded-lg border border-border bg-card p-3 shadow-sm transition-colors',
        grabbed && 'border-primary ring-2 ring-primary/40',
      )}
    >
      <div className="flex items-start gap-1.5">
        <button
          type="button"
          data-grip={card.id}
          aria-pressed={grabbed}
          aria-label={
            grabbed
              ? `Movendo ${card.title}. Use as setas para reposicionar, Enter para soltar, Esc para cancelar.`
              : `Mover ${card.title}. Pressione Enter para pegar.`
          }
          onKeyDown={handleKeyDown}
          className="mt-0.5 shrink-0 cursor-grab rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/40"
        >
          <GripVertical className="size-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => onEdit(card.id)}
          className="flex-1 rounded-sm text-left text-sm font-medium text-foreground outline-none hover:text-primary focus-visible:ring-3 focus-visible:ring-ring/40"
        >
          {card.title}
        </button>
      </div>

      <div className="flex flex-wrap gap-1.5 pl-6">
        <PriorityChip priority={card.priority} />
        {card.dueDate ? <DueChip due={card.dueDate} /> : null}
        {assigneeName ? <AssigneeChip name={assigneeName} /> : null}
        {card.labels.map((label) => (
          <LabelChip key={label} label={label} />
        ))}
      </div>
    </li>
  );
}
