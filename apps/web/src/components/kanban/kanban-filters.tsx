import { SelectField } from '@/components/ui/select';
import type { Member } from '@/lib/kanban-types';
import { DUE_FILTERS, type CardFilters } from '@/lib/kanban-filter';

interface KanbanFiltersProps {
  filters: CardFilters;
  members: Member[];
  labels: string[];
  onChange: (filters: CardFilters) => void;
}

// Barra de filtros do Kanban (F3-T2): responsavel, prazo, etiqueta. Aplica aos
// dois modos (Kanban e Lista) pela mesma funcao pura `filterCards`. Native
// selects (design system) — a11y nativa e testavel em jsdom.
export function KanbanFilters({ filters, members, labels, onChange }: KanbanFiltersProps) {
  return (
    <div className="flex flex-wrap items-end gap-3">
      <SelectField
        label="Responsavel"
        value={filters.assignee}
        onChange={(e) => onChange({ ...filters, assignee: e.target.value })}
        fieldClassName="w-48"
      >
        <option value="all">Todos</option>
        <option value="unassigned">Sem responsavel</option>
        {members.map((member) => (
          <option key={member.userId} value={member.userId}>
            {member.name}
          </option>
        ))}
      </SelectField>

      <SelectField
        label="Prazo"
        value={filters.due}
        onChange={(e) =>
          onChange({ ...filters, due: e.target.value as CardFilters['due'] })
        }
        fieldClassName="w-48"
      >
        {DUE_FILTERS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </SelectField>

      <SelectField
        label="Etiqueta"
        value={filters.label}
        onChange={(e) => onChange({ ...filters, label: e.target.value })}
        fieldClassName="w-48"
        disabled={labels.length === 0}
      >
        <option value="all">Todas</option>
        {labels.map((label) => (
          <option key={label} value={label}>
            {label}
          </option>
        ))}
      </SelectField>
    </div>
  );
}
