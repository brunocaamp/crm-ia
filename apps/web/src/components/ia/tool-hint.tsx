'use client';

import { Loader2, Wrench } from 'lucide-react';

import { cn } from '@/lib/utils';

export type ToolHintState = 'idle' | 'generating' | 'tool';

interface ToolHintProps {
  state: ToolHintState;
  /** Nome da ferramenta em uso — so aplicavel quando state === 'tool'. */
  toolName?: string;
  className?: string;
}

// Microinteracao "o que a IA esta fazendo agora". Hoje o caminho de chat e chat
// puro (nao roda o agent executor), entao so exercitamos 'idle'/'generating'. O
// estado 'tool' ("usando a ferramenta X") ja esta cabeado para quando o backend
// emitir eventos de tool no stream (agentes) — sem inventar hint que o backend
// nao emite.
export function ToolHint({ state, toolName, className }: ToolHintProps) {
  if (state === 'idle') {
    return null;
  }

  const isTool = state === 'tool';
  return (
    <div
      data-slot="tool-hint"
      data-state={state}
      role="status"
      aria-live="polite"
      className={cn(
        'flex items-center gap-2 rounded-lg bg-muted px-3 py-2 text-xs font-medium text-muted-foreground',
        className,
      )}
    >
      {isTool ? (
        <Wrench className="size-3.5 shrink-0" aria-hidden="true" />
      ) : (
        <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
      )}
      <span className="truncate">
        {isTool && toolName ? `Usando a ferramenta ${toolName}...` : 'Gerando resposta...'}
      </span>
    </div>
  );
}
