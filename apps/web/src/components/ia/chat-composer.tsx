'use client';

import { SendHorizontal } from 'lucide-react';
import * as React from 'react';

import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';

interface ChatComposerProps {
  onSend: (content: string) => void;
  disabled?: boolean;
  placeholder?: string;
}

// Caixa de envio. Enter envia; Shift+Enter quebra linha. Desabilita durante o
// streaming (nao empilha requests). Limpa o campo apos enviar.
export function ChatComposer({
  onSend,
  disabled = false,
  placeholder = 'Envie uma mensagem...',
}: ChatComposerProps) {
  const [value, setValue] = React.useState('');

  function submit() {
    const trimmed = value.trim();
    if (!trimmed || disabled) {
      return;
    }
    onSend(trimmed);
    setValue('');
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  }

  return (
    <form
      className="flex items-end gap-2 border-t border-border bg-background p-3"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <Textarea
        value={value}
        onChange={(event) => setValue(event.currentTarget.value)}
        onKeyDown={onKeyDown}
        disabled={disabled}
        placeholder={placeholder}
        aria-label="Mensagem"
        rows={1}
        className="max-h-40"
      />
      <Button
        type="submit"
        size="icon"
        disabled={disabled || value.trim().length === 0}
        aria-label="Enviar mensagem"
      >
        <SendHorizontal />
      </Button>
    </form>
  );
}
