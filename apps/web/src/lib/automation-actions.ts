'use server';

import { apiFetch } from './api';
import type {
  AutomationParseState,
  AutomationSpec,
  CreatedAutomation,
  CreateResult,
} from './automation-types';

// Camada de dados do modulo de automacoes (F3-T4). Server Actions: rodam no
// servidor Next, anexam o Bearer do cookie httpOnly via apiFetch e falam com o
// BFF. O browser nunca fala direto com o apps/api (F0-T8).
//
// 🔴 Tres acoes SEPARADAS de proposito: traduzir (read-only), criar (rascunho) e
// ativar. Nada e criado ate a confirmacao (create); nada roda ate a ativacao —
// que continua sendo o gate de MANAGER do backend. "Nada e ativado sem
// confirmacao" e estrutural: o parse nao persiste, o create nasce `draft`.

/** Traduz a frase em spec + resumo (ou pedido de esclarecimento). Read-only. */
export async function parseAutomationAction(
  utterance: string,
): Promise<AutomationParseState> {
  const res = await apiFetch<AutomationParseState>('/automations/parse', {
    method: 'POST',
    body: JSON.stringify({ utterance }),
  });
  if (!res.ok || !res.data) {
    return { status: 'error', message: transportMessage(res.status) };
  }
  return res.data;
}

/** Cria a automacao como RASCUNHO (nunca ativa). E a confirmacao humana. */
export async function createAutomationAction(input: {
  name: string;
  spec: AutomationSpec;
}): Promise<CreateResult> {
  const res = await apiFetch<CreatedAutomation>('/automations', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  if (!res.ok || !res.data) {
    return { ok: false, message: transportMessage(res.status) };
  }
  return { ok: true, automation: res.data };
}

/** Ativa uma automacao existente. Exige MANAGER no backend (@Roles). */
export async function activateAutomationAction(
  id: string,
): Promise<CreateResult> {
  const res = await apiFetch<CreatedAutomation>(`/automations/${id}/status`, {
    method: 'POST',
    body: JSON.stringify({ status: 'active' }),
  });
  if (!res.ok || !res.data) {
    return { ok: false, message: transportMessage(res.status) };
  }
  return { ok: true, automation: res.data };
}

function transportMessage(status: number): string {
  if (status === 401) return 'Sessao expirada. Entre novamente.';
  if (status === 403) return 'Voce nao tem permissao para esta acao.';
  if (status === 409) return 'Limite de automacoes do workspace atingido.';
  return 'Nao foi possivel falar com o servico agora.';
}
