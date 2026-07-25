'use client';

import * as React from 'react';

import { Select } from '@/components/ui/select';
import { updateConversationModelAction } from '@/lib/chat-actions';
import { MODEL_TIERS, type ModelsResponse } from '@/lib/chat-types';

interface ModelSelectorProps {
  projectId: string;
  conversationId: string;
  /** Modelo atual da conversa (tier ou nome canonico). */
  value: string;
  models: ModelsResponse;
  /** Notifica o pai do novo modelo (usado no proximo envio). */
  onModelChange: (model: string) => void;
}

// Seletor de modelo. Lista os tiers (fast/balanced/deep) + os modelos canonicos
// disponiveis (com chave configurada). Trocar PERSISTE na conversa (PATCH via
// server action) — sobrevive a reload — e avisa o pai para o proximo envio.
export function ModelSelector({
  projectId,
  conversationId,
  value,
  models,
  onModelChange,
}: ModelSelectorProps) {
  const [pending, setPending] = React.useState(false);
  const availableModels = models.data.filter((m) => m.available);

  async function onChange(event: React.ChangeEvent<HTMLSelectElement>) {
    const next = event.currentTarget.value;
    if (next === value) {
      return;
    }
    // Otimista: avisa o pai ja (o proximo envio usa o novo modelo) e persiste.
    onModelChange(next);
    setPending(true);
    try {
      await updateConversationModelAction(projectId, conversationId, next);
    } finally {
      setPending(false);
    }
  }

  return (
    <Select
      value={value}
      onChange={onChange}
      disabled={pending}
      aria-label="Modelo da conversa"
      className="h-8 w-48 text-xs"
    >
      <optgroup label="Tiers">
        {MODEL_TIERS.map((tier) => (
          <option key={tier.value} value={tier.value}>
            {tier.label}
          </option>
        ))}
      </optgroup>
      {availableModels.length > 0 ? (
        <optgroup label="Modelos">
          {availableModels.map((model) => (
            <option key={model.id} value={model.id}>
              {model.id}
            </option>
          ))}
        </optgroup>
      ) : null}
      {/* Se o modelo atual nao esta em nenhuma lista (ex.: canonico indisponivel
          agora), garante que ele apareca selecionado em vez de silenciosamente
          trocar para a primeira opcao. */}
      {value &&
      !MODEL_TIERS.some((t) => t.value === value) &&
      !availableModels.some((m) => m.id === value) ? (
        <option value={value}>{value}</option>
      ) : null}
    </Select>
  );
}
