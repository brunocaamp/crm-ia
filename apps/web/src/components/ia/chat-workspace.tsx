'use client';

import * as React from 'react';

import {
  createConversationAction,
  getProjectContextAction,
  listConversationsAction,
  listMessagesAction,
} from '@/lib/chat-actions';
import type {
  ChatMessage,
  Conversation,
  Folder,
  ModelsResponse,
  Project,
  ProjectContext,
} from '@/lib/chat-types';
import { readSseStream } from '@/lib/sse-parse';
import { ChatComposer } from './chat-composer';
import { ChatThread } from './chat-thread';
import { ContextPanel } from './context-panel';
import { ConversationSidebar } from './conversation-sidebar';
import { ModelSelector } from './model-selector';

interface ChatWorkspaceProps {
  projects: Project[];
  folders: Folder[];
  models: ModelsResponse;
  initialProjectId: string;
}

const DEFAULT_MODEL = 'balanced';
const EMPTY_CONTEXT: ProjectContext = { mcpServers: [], memory: { optedIn: false } };

// Orquestrador do modulo IA (F1-T7). Client component: mantem projeto/conversa/
// mensagens/modelo/contexto e o estado do streaming. Todo acesso a dados passa
// por server actions (BFF) ou pelo Route Handler de streaming — o browser nunca
// fala direto com o apps/api. Escopo sempre tenant (sessao) + projeto (selecao).
export function ChatWorkspace({
  projects,
  folders,
  models,
  initialProjectId,
}: ChatWorkspaceProps) {
  const [selectedProjectId, setSelectedProjectId] = React.useState(initialProjectId);
  const [conversations, setConversations] = React.useState<Conversation[]>([]);
  const [selectedConversationId, setSelectedConversationId] = React.useState<string | null>(null);
  const [messages, setMessages] = React.useState<ChatMessage[]>([]);
  const [model, setModel] = React.useState<string>(DEFAULT_MODEL);
  const [context, setContext] = React.useState<ProjectContext>(EMPTY_CONTEXT);
  const [creating, setCreating] = React.useState(false);
  const [isStreaming, setIsStreaming] = React.useState(false);
  const [streamingContent, setStreamingContent] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);

  // Guarda contra respostas obsoletas: se o usuario troca de projeto/conversa
  // antes de um fetch resolver, ignoramos o resultado antigo.
  const requestToken = React.useRef(0);

  // Carrega conversas + contexto quando o projeto muda (inclui o mount inicial).
  React.useEffect(() => {
    if (!selectedProjectId) {
      return;
    }
    const token = ++requestToken.current;
    void (async () => {
      const [loadedConversations, loadedContext] = await Promise.all([
        listConversationsAction(selectedProjectId),
        getProjectContextAction(selectedProjectId),
      ]);
      if (token !== requestToken.current) {
        return;
      }
      setConversations(loadedConversations);
      setContext(loadedContext);
      const first = loadedConversations[0] ?? null;
      setSelectedConversationId(first?.id ?? null);
      setModel(first?.model ?? DEFAULT_MODEL);
      setMessages([]);
    })();
  }, [selectedProjectId]);

  // Carrega mensagens quando a conversa muda. Quando nao ha conversa
  // selecionada, o efeito de troca de projeto ja zerou as mensagens (evita
  // setState sincrono no corpo deste efeito).
  React.useEffect(() => {
    if (!selectedProjectId || !selectedConversationId) {
      return;
    }
    const token = ++requestToken.current;
    void (async () => {
      const loaded = await listMessagesAction(selectedProjectId, selectedConversationId);
      if (token === requestToken.current) {
        setMessages(loaded);
      }
    })();
  }, [selectedProjectId, selectedConversationId]);

  function handleSelectConversation(conversationId: string) {
    const conversation = conversations.find((c) => c.id === conversationId);
    setSelectedConversationId(conversationId);
    setModel(conversation?.model ?? DEFAULT_MODEL);
    setError(null);
  }

  async function handleNewConversation() {
    if (!selectedProjectId) {
      return;
    }
    setCreating(true);
    try {
      const created = await createConversationAction(selectedProjectId, { model });
      if (created) {
        setConversations((prev) => [created, ...prev]);
        setSelectedConversationId(created.id);
        setModel(created.model ?? DEFAULT_MODEL);
        setMessages([]);
        setError(null);
      }
    } finally {
      setCreating(false);
    }
  }

  async function handleSend(content: string) {
    if (!selectedProjectId || !selectedConversationId || isStreaming) {
      return;
    }
    setError(null);
    const userMessage: ChatMessage = {
      id: `local-user-${Date.now()}`,
      conversationId: selectedConversationId,
      role: 'user',
      content,
    };
    setMessages((prev) => [...prev, userMessage]);
    setIsStreaming(true);
    setStreamingContent('');

    let assembled = '';
    try {
      const response = await fetch('/ia/stream', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          projectId: selectedProjectId,
          conversationId: selectedConversationId,
          content,
          model: model || undefined,
        }),
      });

      if (!response.ok || !response.body) {
        setError('Nao foi possivel enviar a mensagem.');
        return;
      }

      for await (const event of readSseStream(response.body)) {
        if (event.type === 'delta') {
          assembled += event.content;
          setStreamingContent(assembled);
        } else if (event.type === 'error') {
          setError(event.message);
        }
      }
    } catch {
      setError('Falha de conexao ao enviar a mensagem.');
    } finally {
      if (assembled) {
        setMessages((prev) => [
          ...prev,
          {
            id: `local-assistant-${Date.now()}`,
            conversationId: selectedConversationId,
            role: 'assistant',
            content: assembled,
          },
        ]);
      }
      setStreamingContent('');
      setIsStreaming(false);
    }
  }

  const hasConversation = Boolean(selectedConversationId);

  return (
    <div className="flex h-[calc(100vh-8.5rem)] min-h-96 overflow-hidden rounded-xl border border-border bg-background">
      <ConversationSidebar
        projects={projects}
        folders={folders}
        conversations={conversations}
        selectedProjectId={selectedProjectId}
        selectedConversationId={selectedConversationId}
        onSelectProject={setSelectedProjectId}
        onSelectConversation={handleSelectConversation}
        onNewConversation={handleNewConversation}
        creating={creating}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
          <span className="truncate text-sm font-medium text-foreground">
            {hasConversation ? 'Conversa' : 'Selecione ou crie uma conversa'}
          </span>
          {hasConversation && selectedConversationId ? (
            <ModelSelector
              projectId={selectedProjectId}
              conversationId={selectedConversationId}
              value={model}
              models={models}
              onModelChange={setModel}
            />
          ) : null}
        </header>

        {error ? (
          <p role="alert" className="border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-sm text-destructive">
            {error}
          </p>
        ) : null}

        {hasConversation ? (
          <>
            <ChatThread
              messages={messages}
              streamingContent={streamingContent}
              isStreaming={isStreaming}
            />
            <ChatComposer onSend={handleSend} disabled={isStreaming} />
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center p-6">
            <p className="max-w-sm text-center text-sm text-muted-foreground">
              Crie uma conversa para comecar a conversar com a IA neste projeto.
            </p>
          </div>
        )}
      </div>

      <ContextPanel
        context={context}
        isStreaming={isStreaming}
        className="hidden lg:flex"
      />
    </div>
  );
}
