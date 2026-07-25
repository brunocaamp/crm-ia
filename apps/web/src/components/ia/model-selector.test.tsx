import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';

import type { ModelsResponse } from '@/lib/chat-types';
import { ModelSelector } from './model-selector';

// Server action mockada: prova que trocar o modelo PERSISTE (chama o PATCH) sem
// precisar do backend real.
const updateConversationModelAction = vi.fn();
vi.mock('@/lib/chat-actions', () => ({
  updateConversationModelAction: (...args: unknown[]) => updateConversationModelAction(...args),
}));

const models: ModelsResponse = {
  data: [
    { id: 'gpt-4o', providers: ['openai'], available: true },
    { id: 'claude-opus-4-1', providers: ['anthropic'], available: false },
  ],
  tiers: { fast: [], balanced: [], deep: [] },
};

describe('ModelSelector', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateConversationModelAction.mockResolvedValue({ id: 'c1', model: 'deep' });
  });

  it('persists the model change and notifies the parent', async () => {
    const onModelChange = vi.fn();
    render(
      <ModelSelector
        projectId="p1"
        conversationId="c1"
        value="balanced"
        models={models}
        onModelChange={onModelChange}
      />,
    );

    fireEvent.change(screen.getByLabelText('Modelo da conversa'), { target: { value: 'deep' } });

    // Otimista: avisa o pai imediatamente (proximo envio ja usa o novo modelo).
    expect(onModelChange).toHaveBeenCalledWith('deep');
    // E persiste via PATCH no BFF.
    await waitFor(() =>
      expect(updateConversationModelAction).toHaveBeenCalledWith('p1', 'c1', 'deep'),
    );
  });

  it('lists tiers and only available canonical models', () => {
    render(
      <ModelSelector
        projectId="p1"
        conversationId="c1"
        value="fast"
        models={models}
        onModelChange={vi.fn()}
      />,
    );
    expect(screen.getByRole('option', { name: 'Rapido' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'gpt-4o' })).toBeInTheDocument();
    // Modelo indisponivel nao aparece na lista.
    expect(screen.queryByRole('option', { name: 'claude-opus-4-1' })).not.toBeInTheDocument();
  });

  it('does not persist when the value is unchanged', () => {
    render(
      <ModelSelector
        projectId="p1"
        conversationId="c1"
        value="balanced"
        models={models}
        onModelChange={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText('Modelo da conversa'), { target: { value: 'balanced' } });
    expect(updateConversationModelAction).not.toHaveBeenCalled();
  });

  it('has no accessibility violations', async () => {
    const { container } = render(
      <ModelSelector
        projectId="p1"
        conversationId="c1"
        value="balanced"
        models={models}
        onModelChange={vi.fn()}
      />,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});
