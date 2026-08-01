import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Select } from '@/components/ui/select';
import type { BoardDetail } from '@/lib/kanban-types';
import { filterCards, type CardFilters } from '@/lib/kanban-filter';
import { DueChip, LabelChip, PriorityChip } from './card-chips';

interface BoardListViewProps {
  board: BoardDetail;
  filters: CardFilters;
  now: number;
  assigneeName: (id: string | null) => string | null;
  onMoveToColumn: (cardId: string, toColumnId: string) => void;
  onEditCard: (cardId: string) => void;
}

// Visao Lista do board (F3-T2): tabela plana de todas as tarefas, respeitando os
// mesmos filtros do Kanban (mesma funcao pura). Mover sem mouse nem DnD: um
// <select> de coluna por linha (acessivel, testavel) — muda a coluna do card.
export function BoardListView({
  board,
  filters,
  now,
  assigneeName,
  onMoveToColumn,
  onEditCard,
}: BoardListViewProps) {
  const rows = board.columns.flatMap((column) =>
    filterCards(column.cards, filters, now).map((card) => ({ card, column })),
  );

  if (rows.length === 0) {
    return (
      <p className="rounded-lg border border-border bg-card p-6 text-center text-sm text-muted-foreground">
        Nenhuma tarefa corresponde aos filtros.
      </p>
    );
  }

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Tarefa</TableHead>
          <TableHead>Coluna</TableHead>
          <TableHead>Responsavel</TableHead>
          <TableHead>Prioridade</TableHead>
          <TableHead>Prazo</TableHead>
          <TableHead>Etiquetas</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map(({ card, column }) => (
          <TableRow key={card.id}>
            <TableCell>
              <button
                type="button"
                onClick={() => onEditCard(card.id)}
                className="rounded-sm text-left font-medium text-foreground outline-none hover:text-primary focus-visible:ring-3 focus-visible:ring-ring/40"
              >
                {card.title}
              </button>
            </TableCell>
            <TableCell>
              <Select
                aria-label={`Mover ${card.title} de coluna`}
                value={column.id}
                onChange={(e) => onMoveToColumn(card.id, e.target.value)}
                className="h-8"
              >
                {board.columns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </Select>
            </TableCell>
            <TableCell className="text-muted-foreground">
              {assigneeName(card.assigneeId) ?? '—'}
            </TableCell>
            <TableCell>
              <PriorityChip priority={card.priority} />
            </TableCell>
            <TableCell>
              {card.dueDate ? (
                <DueChip due={card.dueDate} />
              ) : (
                <span className="text-muted-foreground">—</span>
              )}
            </TableCell>
            <TableCell>
              <div className="flex flex-wrap gap-1">
                {card.labels.length === 0 ? (
                  <span className="text-muted-foreground">—</span>
                ) : (
                  card.labels.map((label) => <LabelChip key={label} label={label} />)
                )}
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
