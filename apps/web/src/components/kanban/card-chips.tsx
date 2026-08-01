import * as React from 'react';

import { cn } from '@/lib/utils';
import type { CardPriority } from '@/lib/kanban-types';

// Chips de feature do Kanban (F3-T2). Componentes de FEATURE (nao primitivos
// `ui/*`), entao sem exigencia de stories/test do design system — mas cor sempre
// por token (zero hardcoded). Reusados pelo card e pela linha da Lista.

const PRIORITY_STYLES: Record<CardPriority, string> = {
  low: 'bg-muted text-muted-foreground',
  medium: 'bg-info/10 text-info',
  high: 'bg-warning/10 text-warning',
  urgent: 'bg-destructive/10 text-destructive',
};

const PRIORITY_LABELS: Record<CardPriority, string> = {
  low: 'Baixa',
  medium: 'Media',
  high: 'Alta',
  urgent: 'Urgente',
};

export function priorityLabel(priority: CardPriority): string {
  return PRIORITY_LABELS[priority];
}

const dateFmt = new Intl.DateTimeFormat('pt-BR', {
  day: '2-digit',
  month: 'short',
});

export function formatDueDate(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : dateFmt.format(date);
}

export function isOverdue(iso: string | null, now: number = Date.now()): boolean {
  if (!iso) return false;
  const at = new Date(iso).getTime();
  return !Number.isNaN(at) && at < now;
}

function Chip({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium',
        className,
      )}
      {...props}
    />
  );
}

export function PriorityChip({ priority }: { priority: CardPriority }) {
  return (
    <Chip className={PRIORITY_STYLES[priority]}>
      {/* Cor sozinha nao comunica (daltonismo): o rotulo textual sempre aparece. */}
      Prioridade {PRIORITY_LABELS[priority].toLowerCase()}
    </Chip>
  );
}

export function LabelChip({ label }: { label: string }) {
  return (
    <Chip className="bg-secondary text-secondary-foreground">
      <span className="sr-only">Etiqueta: </span>
      {label}
    </Chip>
  );
}

export function DueChip({ due }: { due: string }) {
  const formatted = formatDueDate(due);
  if (!formatted) return null;
  const overdue = isOverdue(due);
  return (
    <Chip className={overdue ? 'bg-destructive/10 text-destructive' : 'bg-muted text-muted-foreground'}>
      <span className="sr-only">{overdue ? 'Prazo vencido: ' : 'Prazo: '}</span>
      {formatted}
    </Chip>
  );
}

export function AssigneeChip({ name }: { name: string }) {
  return (
    <Chip className="bg-primary/10 text-primary">
      <span className="sr-only">Responsavel: </span>
      {name}
    </Chip>
  );
}
