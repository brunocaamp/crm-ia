'use client';

import * as React from 'react';

import { cn } from '@/lib/utils';
import type { ChatMessage } from '@/lib/chat-types';

// Uma mensagem exibida. O texto do assistente vai em `whitespace-pre-wrap`
// (preserva quebras) — markdown rico fica como follow-up, sem dependencia nova.
function MessageBubble({ role, content }: { role: 'user' | 'assistant'; content: string }) {
  const isUser = role === 'user';
  return (
    <div className={cn('flex w-full', isUser ? 'justify-end' : 'justify-start')}>
      <div
        data-slot="message-bubble"
        data-role={role}
        className={cn(
          'max-w-[85%] rounded-2xl px-4 py-2.5 text-sm whitespace-pre-wrap',
          isUser
            ? 'bg-primary text-primary-foreground'
            : 'bg-muted text-foreground',
        )}
      >
        {content}
      </div>
    </div>
  );
}

interface ChatThreadProps {
  messages: ChatMessage[];
  /** Texto do assistente em andamento (streaming). Vazio = sem stream ativo. */
  streamingContent?: string;
  isStreaming?: boolean;
  emptyHint?: string;
}

// Lista de mensagens estilo chat, com auto-scroll para o fim a cada novo token.
export function ChatThread({
  messages,
  streamingContent = '',
  isStreaming = false,
  emptyHint = 'Comece a conversa enviando uma mensagem.',
}: ChatThreadProps) {
  const bottomRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    // scrollIntoView pode nao existir em ambientes sem layout (jsdom).
    bottomRef.current?.scrollIntoView?.({ block: 'end' });
  }, [messages, streamingContent, isStreaming]);

  const isEmpty = messages.length === 0 && !isStreaming;

  return (
    <div
      className="flex flex-1 flex-col gap-4 overflow-y-auto p-4"
      role="log"
      aria-live="polite"
      aria-label="Mensagens da conversa"
    >
      {isEmpty ? (
        <p className="m-auto max-w-sm text-center text-sm text-muted-foreground">{emptyHint}</p>
      ) : null}

      {messages
        .filter((m) => m.role !== 'system')
        .map((message) => (
          <MessageBubble
            key={message.id}
            role={message.role === 'user' ? 'user' : 'assistant'}
            content={message.content}
          />
        ))}

      {isStreaming ? (
        <div className="flex w-full justify-start" data-slot="streaming-bubble">
          <div className="max-w-[85%] rounded-2xl bg-muted px-4 py-2.5 text-sm whitespace-pre-wrap text-foreground">
            {streamingContent}
            <span
              className="ml-0.5 inline-block h-4 w-1.5 translate-y-0.5 animate-pulse bg-foreground/60 align-middle"
              aria-hidden="true"
            />
          </div>
        </div>
      ) : null}

      <div ref={bottomRef} />
    </div>
  );
}
