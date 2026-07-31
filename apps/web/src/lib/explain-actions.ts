'use server';

import { apiFetch } from './api';
import { buildExplainRequest, type DashboardFilters, type ExplainTarget } from './dashboard-panels';
import type { ExplainMetricResponse, ExplainRunState } from './explain-types';

// "Explicar este numero" (F2-T12). Server Action: roda no servidor Next, anexa
// o Bearer do cookie httpOnly e fala com o BFF — o browser nunca fala direto
// com o apps/api, e o token nunca cruza o cliente (F0-T8).
//
// Como o `runDashboardAction`, recebe os FILTROS + o alvo e monta o pedido com
// o modulo puro. O cliente nao compoe consulta: a fonte unica do recorte e
// `dashboard-panels.ts`.
export async function explainMetricAction(
  filters: DashboardFilters,
  target: ExplainTarget,
): Promise<ExplainRunState> {
  const request = buildExplainRequest(filters, target);
  if (!request) {
    return { kind: 'error', message: 'Canal desconhecido: nao ha o que explicar.' };
  }

  const res = await apiFetch<ExplainMetricResponse>('/ai/explain-metric', {
    method: 'POST',
    body: JSON.stringify(request),
  });

  if (!res.ok || !res.data) {
    return { kind: 'error', message: transportMessage(res.status) };
  }
  // 🔴 `status: "failed"` chega com HTTP 200: e guardrail, nao falha de
  // sistema. O motivo vai inteiro para a tela.
  if (res.data.status !== 'completed' || !res.data.explanation) {
    return { kind: 'failed', reason: res.data.reason };
  }
  return {
    kind: 'ok',
    explanation: res.data.explanation,
    cached: res.data.cached,
  };
}

function transportMessage(status: number): string {
  if (status === 401) {
    return 'Sessao expirada. Entre novamente para pedir a explicacao.';
  }
  if (status === 400) {
    return 'Este projeto nao tem fontes vinculadas, entao nao ha numero para explicar.';
  }
  return 'Nao foi possivel falar com o servico de IA agora.';
}
