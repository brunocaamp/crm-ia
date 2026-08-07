'use server';

import { apiFetch } from './api';
import type {
  AutomationParseState,
  AutomationSpec,
  CreatedAutomation,
  CreateResult,
} from './automation-types';
import type {
  AutomationPreview,
  PreviewState,
} from './automation-preview-types';

// Camada de dados do modulo de automacoes (F3-T4). Server Actions: rodam no
// servidor Next, anexam o Bearer do cookie httpOnly via apiFetch e falam com o
// BFF. O browser nunca fala direto com o apps/api (F0-T8).
//
// 🔴 Acoes SEPARADAS de proposito: traduzir (read-only), pre-visualizar
// (read-only), criar (rascunho) e ativar. Nada e criado ate a confirmacao
// (create); nada roda ate a ativacao — que continua sendo o gate de MANAGER do
// backend. "Nada e ativado sem confirmacao" e estrutural: o parse e o preview
// nao persistem, e o create nasce `draft`.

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

/**
 * 🔒 Sandbox (F3-T7): o que a automacao TERIA feito na janela historica.
 *
 * Read-only de ponta a ponta — nao cria, nao ativa, nao grava. E o passo entre
 * traduzir e confirmar, para uma spec que ainda nao existe no banco.
 */
export async function previewAutomationSpecAction(
  spec: AutomationSpec,
  days?: number,
): Promise<PreviewState> {
  return toPreviewState(
    await apiFetch<AutomationPreview | { errors?: string[] }>(
      '/automations/preview',
      { method: 'POST', body: JSON.stringify({ spec, days }) },
    ),
  );
}

/** Preview de uma automacao SALVA — o caso do card: antes de ativar. */
export async function previewAutomationAction(
  id: string,
  days?: number,
): Promise<PreviewState> {
  return toPreviewState(
    await apiFetch<AutomationPreview | { errors?: string[] }>(
      `/automations/${id}/preview`,
      { method: 'POST', body: JSON.stringify({ days }) },
    ),
  );
}

// 400 NAO e falha de transporte: a spec e que nao fecha, e a lista de erros do
// backend e o que ensina a corrigir. Engolir isso num "nao foi possivel" tiraria
// do usuario a unica informacao acionavel (mesmo criterio da F2-T12).
function toPreviewState(
  res: Awaited<ReturnType<typeof apiFetch<AutomationPreview | { errors?: string[] }>>>,
): PreviewState {
  if (res.ok && res.data) {
    return { status: 'ok', preview: res.data as AutomationPreview };
  }
  if (res.status === 400) {
    const errors = (res.data as { errors?: string[] } | null)?.errors;
    return {
      status: 'invalid',
      errors: errors?.length ? errors : ['A automacao nao pode ser simulada.'],
    };
  }
  return { status: 'error', message: transportMessage(res.status) };
}

function transportMessage(status: number): string {
  if (status === 401) return 'Sessao expirada. Entre novamente.';
  if (status === 403) return 'Voce nao tem permissao para esta acao.';
  if (status === 409) return 'Limite de automacoes do workspace atingido.';
  return 'Nao foi possivel falar com o servico agora.';
}
