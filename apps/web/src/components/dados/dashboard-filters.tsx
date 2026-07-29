'use client';

import * as React from 'react';

import { SelectField } from '@/components/ui/select';
import {
  CHANNELS,
  PERIOD_PRESETS,
  accountsForChannel,
  type ChannelFilter,
  type DashboardFilters,
  type PeriodPreset,
} from '@/lib/dashboard-panels';
import type { MetricSourcePair } from '@/lib/dashboard-types';
import type { Project } from '@/lib/chat-types';

interface DashboardFiltersBarProps {
  filters: DashboardFilters;
  projects: Project[];
  /** Vinculos do projeto (F2-T7) — alimentam o seletor de conta. */
  sources: MetricSourcePair[];
  onChange: (next: DashboardFilters) => void;
  disabled?: boolean;
}

// Barra de filtros: projeto (escopo), periodo, canal e conta, mais o toggle de
// comparacao. Todos os campos usam SelectField do design system, que ja associa
// <label> e descricao/erro via aria-describedby.
export function DashboardFiltersBar({
  filters,
  projects,
  sources,
  onChange,
  disabled = false,
}: DashboardFiltersBarProps) {
  const compareId = React.useId();
  const accounts = accountsForChannel(sources, filters.channel);
  const accountDisabled = disabled || filters.channel === 'all';

  return (
    <div className="flex flex-wrap items-end gap-4 rounded-xl border border-border bg-card p-4">
      <SelectField
        label="Projeto"
        fieldClassName="min-w-48 flex-1"
        value={filters.projectId}
        disabled={disabled}
        onChange={(event) =>
          // Trocar de projeto troca o vinculo de fontes: a conta escolhida pode
          // nem existir no projeto novo.
          onChange({ ...filters, projectId: event.target.value, accountId: null })
        }
      >
        {projects.map((project) => (
          <option key={project.id} value={project.id}>
            {project.name}
          </option>
        ))}
      </SelectField>

      <SelectField
        label="Periodo"
        fieldClassName="min-w-44"
        value={filters.period}
        disabled={disabled}
        onChange={(event) => onChange({ ...filters, period: event.target.value as PeriodPreset })}
      >
        {PERIOD_PRESETS.map((preset) => (
          <option key={preset.value} value={preset.value}>
            {preset.label}
          </option>
        ))}
      </SelectField>

      <SelectField
        label="Canal"
        fieldClassName="min-w-44"
        value={filters.channel}
        disabled={disabled}
        onChange={(event) =>
          // Conta e sempre DENTRO de um canal — trocar o canal invalida a conta.
          onChange({
            ...filters,
            channel: event.target.value as ChannelFilter,
            accountId: null,
          })
        }
      >
        <option value="all">Todos os canais</option>
        {CHANNELS.map((channel) => (
          <option key={channel.id} value={channel.id}>
            {channel.label}
          </option>
        ))}
      </SelectField>

      <SelectField
        label="Conta"
        fieldClassName="min-w-52"
        value={filters.accountId ?? ''}
        disabled={accountDisabled}
        description={
          filters.channel === 'all'
            ? 'Escolha um canal para filtrar por conta.'
            : 'Contas vinculadas a este projeto.'
        }
        onChange={(event) => onChange({ ...filters, accountId: event.target.value || null })}
      >
        <option value="">Todas as contas</option>
        {accounts.map((accountId) => (
          <option key={accountId} value={accountId}>
            {accountId}
          </option>
        ))}
      </SelectField>

      <div className="flex items-center gap-2 pb-2">
        <input
          id={compareId}
          type="checkbox"
          checked={filters.compare}
          disabled={disabled}
          onChange={(event) => onChange({ ...filters, compare: event.target.checked })}
          className="size-4 rounded-sm border border-input accent-primary outline-none focus-visible:ring-3 focus-visible:ring-ring/40 disabled:opacity-50"
        />
        <label htmlFor={compareId} className="text-sm font-medium text-foreground">
          Comparar com o periodo anterior
        </label>
      </div>
    </div>
  );
}
