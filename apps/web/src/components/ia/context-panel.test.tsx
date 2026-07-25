import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { axe } from 'vitest-axe';

import type { ProjectContext } from '@/lib/chat-types';
import { ContextPanel } from './context-panel';

const context: ProjectContext = {
  memory: { optedIn: true },
  mcpServers: [
    { id: 'crm', url: 'http://crm', scopes: [], authorized: true },
    { id: 'meta', url: 'http://meta', scopes: [], authorized: false },
  ],
};

describe('ContextPanel', () => {
  it('renders active memory state and connected tools', () => {
    render(<ContextPanel context={context} />);
    expect(screen.getByText(/respostas usam suas memorias/i)).toBeInTheDocument();
    expect(screen.getByText('crm')).toBeInTheDocument();
    expect(screen.getByText('meta')).toBeInTheDocument();
    // Estado por servidor: um conectado, um desconectado.
    expect(screen.getByText('Conectado')).toBeInTheDocument();
    expect(screen.getByText('Desconectado')).toBeInTheDocument();
  });

  it('shows the generic streaming hint while generating (no fake tool name)', () => {
    render(<ContextPanel context={context} isStreaming />);
    expect(screen.getByRole('status')).toHaveTextContent(/gerando resposta/i);
  });

  it('shows a tool hint only when the backend provides a tool name', () => {
    render(<ContextPanel context={context} isStreaming activeTool="mcp__crm__list_projects" />);
    expect(screen.getByRole('status')).toHaveTextContent(/usando a ferramenta mcp__crm__list_projects/i);
  });

  it('handles the inactive/empty state', () => {
    render(<ContextPanel context={{ memory: { optedIn: false }, mcpServers: [] }} />);
    expect(screen.getByText(/inativa/i)).toBeInTheDocument();
    expect(screen.getByText(/nenhum servidor mcp/i)).toBeInTheDocument();
  });

  it('has no accessibility violations', async () => {
    const { container } = render(<ContextPanel context={context} isStreaming />);
    expect(await axe(container)).toHaveNoViolations();
  });
});
