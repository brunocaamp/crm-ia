'use client';

import { BrainCircuit, Plug, PlugZap } from 'lucide-react';

import { cn } from '@/lib/utils';
import type { ProjectContext } from '@/lib/chat-types';
import { ToolHint } from './tool-hint';

interface ContextPanelProps {
  context: ProjectContext;
  isStreaming?: boolean;
  /** Ferramenta em uso, quando o backend emitir (futuro). */
  activeTool?: string;
  className?: string;
}

// Painel de contexto: o que a IA "enxerga" neste projeto — memoria de longo
// prazo (opt-in) e ferramentas/MCP conectadas — mais o estado do turno atual.
export function ContextPanel({ context, isStreaming, activeTool, className }: ContextPanelProps) {
  const { memory, mcpServers } = context;
  const hintState = activeTool ? 'tool' : isStreaming ? 'generating' : 'idle';

  return (
    <aside
      aria-label="Contexto da conversa"
      className={cn('flex w-72 shrink-0 flex-col gap-4 border-l border-border bg-sidebar p-4', className)}
    >
      <ToolHint state={hintState} toolName={activeTool} />

      <section className="flex flex-col gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <BrainCircuit className="size-4 shrink-0 text-primary" aria-hidden="true" />
          Memoria de longo prazo
        </h2>
        <div className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 text-sm">
          <span
            data-slot="memory-status"
            data-active={memory.optedIn}
            className={cn(
              'inline-block size-2 shrink-0 rounded-full',
              memory.optedIn ? 'bg-success' : 'bg-muted-foreground/40',
            )}
            aria-hidden="true"
          />
          <span className="text-muted-foreground">
            {memory.optedIn
              ? 'Ativa — respostas usam suas memorias deste projeto.'
              : 'Inativa — ative nas configuracoes do projeto.'}
          </span>
        </div>
      </section>

      <section className="flex min-h-0 flex-1 flex-col gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Plug className="size-4 shrink-0 text-primary" aria-hidden="true" />
          Ferramentas conectadas
        </h2>
        {mcpServers.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhum servidor MCP disponivel.</p>
        ) : (
          <ul className="flex flex-col gap-1.5 overflow-y-auto" aria-label="Servidores MCP">
            {mcpServers.map((server) => (
              <li
                key={server.id}
                className="flex items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 text-sm"
              >
                <PlugZap
                  className={cn(
                    'size-4 shrink-0',
                    server.authorized ? 'text-success' : 'text-muted-foreground/50',
                  )}
                  aria-hidden="true"
                />
                <span className="flex-1 truncate text-foreground">{server.id}</span>
                <span
                  data-slot="mcp-status"
                  data-authorized={server.authorized}
                  className={cn(
                    'rounded-full px-2 py-0.5 text-xs font-medium',
                    server.authorized
                      ? 'bg-success/15 text-success'
                      : 'bg-muted text-muted-foreground',
                  )}
                >
                  {server.authorized ? 'Conectado' : 'Desconectado'}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </aside>
  );
}
