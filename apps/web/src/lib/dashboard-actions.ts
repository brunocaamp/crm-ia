'use server';

import { apiFetch } from './api';
import { buildDashboardPanels, type DashboardFilters } from './dashboard-panels';
import type {
  DashboardQueryResponse,
  MetricSourcePair,
  PanelResult,
  ResolvedMetric,
} from './dashboard-types';

// Camada de dados do modulo de dashboards (F2-T9). Server Actions: rodam no
// servidor Next, anexam o Bearer do cookie httpOnly via apiFetch e falam com o
// BFF (NestJS). O browser nunca fala direto com o apps/api (F0-T8).

export interface DashboardRunResult {
  results: PanelResult[];
  /** Mensagem de falha do LOTE INTEIRO (rede, 401, 400). Erro de um painel so
   *  viaja dentro de `results` com `ok:false` e nao entra aqui (F2-T8). */
  error: string | null;
}

/**
 * Roda o dashboard: filtros -> lote de paineis -> `POST /dashboards/query`.
 *
 * A action recebe os FILTROS, nao uma lista de paineis crua. A especificacao do
 * lote (quais metricas, com que `source`/`level`) fica do lado do servidor, num
 * modulo puro e testado — o cliente nao monta consulta. Nao e barreira de
 * seguranca (o backend valida tudo e escopa por tenant de qualquer jeito), e
 * sim uma fonte unica da composicao.
 */
export async function runDashboardAction(filters: DashboardFilters): Promise<DashboardRunResult> {
  const panels = buildDashboardPanels(filters);
  const res = await apiFetch<DashboardQueryResponse>('/dashboards/query', {
    method: 'POST',
    body: JSON.stringify({ panels }),
  });

  if (!res.ok || !res.data) {
    return {
      results: [],
      error:
        res.status === 401
          ? 'Sessao expirada. Entre novamente para ver os dados.'
          : 'Nao foi possivel carregar os dados do dashboard.',
    };
  }
  return { results: res.data.results, error: null };
}

/** Contas vinculadas ao projeto (F2-T7) — alimenta o seletor de conta. */
export async function listProjectSourcesAction(projectId: string): Promise<MetricSourcePair[]> {
  const res = await apiFetch<{ sources: MetricSourcePair[] }>(
    `/projects/${projectId}/metric-sources`,
  );
  return res.ok && res.data ? res.data.sources : [];
}

/** Catalogo de metricas: rotulo, unidade e avisos vem dele, nunca do front. */
export async function listMetricCatalogAction(): Promise<ResolvedMetric[]> {
  const res = await apiFetch<{ metrics: ResolvedMetric[] }>('/metrics/catalog');
  return res.ok && res.data ? res.data.metrics : [];
}
