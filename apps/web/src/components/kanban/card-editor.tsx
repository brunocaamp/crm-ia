import { Trash2, X } from 'lucide-react';
import * as React from 'react';

import { Button } from '@/components/ui/button';
import { InputField } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select';
import { TextareaField } from '@/components/ui/textarea';
import { CARD_PRIORITIES, type Card, type CardPriority, type Member } from '@/lib/kanban-types';
import type { CardInput } from '@/lib/kanban-actions';
import { priorityLabel } from './card-chips';

interface CardEditorProps {
  card: Card;
  members: Member[];
  onSave: (patch: Partial<Omit<CardInput, 'columnId'>>) => void;
  onDelete: () => void;
  onClose: () => void;
}

// data ISO -> valor de <input type="date"> (yyyy-mm-dd), na parte de data local.
function toDateInput(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(0, 10);
}

function parseLabels(raw: string): string[] {
  const seen = new Set<string>();
  for (const label of raw.split(',')) {
    const trimmed = label.trim();
    if (trimmed) seen.add(trimmed);
  }
  return [...seen];
}

// Editor inline de card (F3-T2). Nao e modal: o design system nao tem Dialog e um
// focus-trap caseiro e a11y que quebra (mesma decisao da F2-T12). Painel `region`
// rotulado; remonta a cada card (key pelo id no pai) para comecar com o estado
// fresco. Envia so os campos como PATCH (semantica nullable do backend: '' -> null).
export function CardEditor({ card, members, onSave, onDelete, onClose }: CardEditorProps) {
  const [title, setTitle] = React.useState(card.title);
  const [description, setDescription] = React.useState(card.description ?? '');
  const [assigneeId, setAssigneeId] = React.useState(card.assigneeId ?? '');
  const [priority, setPriority] = React.useState<CardPriority>(card.priority);
  const [dueDate, setDueDate] = React.useState(toDateInput(card.dueDate));
  const [labels, setLabels] = React.useState(card.labels.join(', '));

  const save = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) return;
    onSave({
      title: trimmed,
      description: description.trim() ? description.trim() : null,
      assigneeId: assigneeId ? assigneeId : null,
      priority,
      dueDate: dueDate ? dueDate : null,
      labels: parseLabels(labels),
    });
  };

  return (
    <section
      aria-label={`Editar tarefa ${card.title}`}
      className="flex w-full max-w-md shrink-0 flex-col gap-4 rounded-xl border border-border bg-card p-4 shadow-md"
    >
      <header className="flex items-center justify-between gap-2">
        <h2 className="font-heading text-sm font-semibold text-foreground">Editar tarefa</h2>
        <Button type="button" size="icon-sm" variant="ghost" onClick={onClose} aria-label="Fechar editor">
          <X className="size-4" aria-hidden="true" />
        </Button>
      </header>

      <form onSubmit={save} className="flex flex-col gap-3">
        <InputField
          label="Titulo"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          required
        />
        <TextareaField
          label="Descricao"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
        <SelectField
          label="Responsavel"
          value={assigneeId}
          onChange={(e) => setAssigneeId(e.target.value)}
        >
          <option value="">Sem responsavel</option>
          {members.map((member) => (
            <option key={member.userId} value={member.userId}>
              {member.name}
            </option>
          ))}
        </SelectField>
        <div className="grid grid-cols-2 gap-3">
          <SelectField
            label="Prioridade"
            value={priority}
            onChange={(e) => setPriority(e.target.value as CardPriority)}
          >
            {CARD_PRIORITIES.map((value) => (
              <option key={value} value={value}>
                {priorityLabel(value)}
              </option>
            ))}
          </SelectField>
          <InputField
            label="Prazo"
            type="date"
            value={dueDate}
            onChange={(e) => setDueDate(e.target.value)}
          />
        </div>
        <InputField
          label="Etiquetas"
          value={labels}
          onChange={(e) => setLabels(e.target.value)}
          description="Separadas por virgula"
        />

        <div className="flex items-center justify-between gap-2 pt-1">
          <Button type="submit">Salvar</Button>
          <Button type="button" variant="destructive" onClick={onDelete}>
            <Trash2 className="size-4" aria-hidden="true" />
            Excluir
          </Button>
        </div>
      </form>
    </section>
  );
}
