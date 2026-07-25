import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Conversation, ModelsResponse, ProjectContext } from '@/lib/chat-types';
import { ChatWorkspace } from './chat-workspace';

// --- Server actions mockadas (o BFF nao roda no jsdom) --------------------
const listConversationsAction = vi.fn();
const getProjectContextAction = vi.fn();
const listMessagesAction = vi.fn();
const createConversationAction = vi.fn();
const updateConversationModelAction = vi.fn();

vi.mock('@/lib/chat-actions', () => ({
  listConversationsAction: (...a: unknown[]) => listConversationsAction(...a),
  getProjectContextAction: (...a: unknown[]) => getProjectContextAction(...a),
  listMessagesAction: (...a: unknown[]) => listMessagesAction(...a),
  createConversationAction: (...a: unknown[]) => createConversationAction(...a),
  updateConversationModelAction: (...a: unknown[]) => updateConversationModelAction(...a),
}));

const models: ModelsResponse = {
  data: [{ id: 'gpt-4o', providers: ['openai'], available: true }],
  tiers: { fast: [], balanced: [], deep: [] },
};

const conversation: Conversation = {
  id: 'c1',
  projectId: 'p1',
  title: 'Conversa 1',
  model: 'balanced',
};

const context: ProjectContext = {
  memory: { optedIn: true },
  mcpServers: [{ id: 'crm', url: 'http://crm', scopes: [], authorized: true }],
};

// Constroi uma Response de streaming (SSE) como a que o Route Handler /ia/stream
// devolve: chunks de delta + evento de persistencia + [DONE].
function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return { ok: true, status: 200, body } as unknown as Response;
}

function renderWorkspace() {
  return render(
    <ChatWorkspace
      projects={[{ id: 'p1', name: 'Projeto 1', folderId: null }]}
      folders={[]}
      models={models}
      initialProjectId="p1"
    />,
  );
}

describe('ChatWorkspace (streaming e2e)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listConversationsAction.mockResolvedValue([conversation]);
    getProjectContextAction.mockResolvedValue(context);
    listMessagesAction.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('streams an assistant reply token-by-token and renders the final message', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        `data: ${JSON.stringify({ model: 'gpt-4o', provider: 'openai', choices: [{ delta: { content: 'Ola' } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: ', mundo!' } }] })}\n\n`,
        `data: ${JSON.stringify({ event: 'message.persisted', messageId: 'm1', conversationId: 'c1' })}\n\n`,
        'data: [DONE]\n\n',
      ]),
    );
    vi.stubGlobal('fetch', fetchMock);

    renderWorkspace();

    // Conversa carregada no mount -> o composer aparece.
    const input = await screen.findByLabelText('Mensagem');
    fireEvent.change(input, { target: { value: 'Oi IA' } });
    fireEvent.click(screen.getByRole('button', { name: /enviar mensagem/i }));

    // A mensagem do usuario aparece imediatamente (otimista).
    expect(await screen.findByText('Oi IA')).toBeInTheDocument();

    // O texto do assistente e montado a partir do stream.
    expect(await screen.findByText('Ola, mundo!')).toBeInTheDocument();

    // O envio foi para o Route Handler com o escopo correto.
    expect(fetchMock).toHaveBeenCalledWith(
      '/ia/stream',
      expect.objectContaining({ method: 'POST' }),
    );
    const sentBody = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(sentBody).toMatchObject({
      projectId: 'p1',
      conversationId: 'c1',
      content: 'Oi IA',
      model: 'balanced',
    });
  });

  it('shows an error when the stream request fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 429, body: null } as unknown as Response),
    );

    renderWorkspace();
    const input = await screen.findByLabelText('Mensagem');
    fireEvent.change(input, { target: { value: 'Oi' } });
    fireEvent.click(screen.getByRole('button', { name: /enviar mensagem/i }));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/nao foi possivel enviar/i),
    );
  });

  it('creates a new conversation on demand', async () => {
    createConversationAction.mockResolvedValue({
      id: 'c2',
      projectId: 'p1',
      title: null,
      model: 'balanced',
    });

    renderWorkspace();
    await screen.findByLabelText('Mensagem');

    fireEvent.click(screen.getByRole('button', { name: /nova conversa/i }));
    await waitFor(() =>
      expect(createConversationAction).toHaveBeenCalledWith('p1', { model: 'balanced' }),
    );
  });
});
