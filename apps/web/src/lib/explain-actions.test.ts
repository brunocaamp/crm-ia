import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DashboardFilters, ExplainTarget } from './dashboard-panels';
import type { ExplainMetricResponse } from './explain-types';

const apiFetch = vi.fn();

vi.mock('./api', () => ({
  apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

import { explainMetricAction } from './explain-actions';

const FILTERS: DashboardFilters = {
  projectId: '11111111-1111-4111-8111-111111111111',
  period: '28d',
  channel: 'meta_ads',
  accountId: 'act_1',
  compare: true,
};

const TARGET: ExplainTarget = {
  channelId: 'meta_ads',
  metric: 'spend',
  from: '2026-06-01T00:00:00.000Z',
  to: '2026-06-29T00:00:00.000Z',
  currentValue: 1400,
  previousValue: 1000,
};

function ok<T>(data: T, status = 200) {
  return { ok: true, status, data };
}

function response(overrides: Partial<ExplainMetricResponse> = {}): ExplainMetricResponse {
  return {
    runId: 'run-1',
    status: 'completed',
    cached: false,
    reason: null,
    explanation: {
      summary: 'Uma campanha puxou o gasto.',
      factors: [],
      confidence: 'medium',
      sources: ['meta_ads'],
      caveats: [],
    },
    ...overrides,
  };
}

describe('explainMetricAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('envia o recorte do painel e classifica um run bem-sucedido como ok', async () => {
    apiFetch.mockResolvedValue(ok(response({ cached: true })));

    const result = await explainMetricAction(FILTERS, TARGET);

    expect(apiFetch).toHaveBeenCalledWith(
      '/ai/explain-metric',
      expect.objectContaining({ method: 'POST' }),
    );
    const body = JSON.parse((apiFetch.mock.calls[0][1] as { body: string }).body) as unknown;
    expect(body).toMatchObject({
      metric: 'spend',
      source: 'meta_ads',
      from: '2026-06-01T00:00:00.000Z',
      to: '2026-06-29T00:00:00.000Z',
      currentValue: 1400,
      previousValue: 1000,
      filters: { level: 'account' },
      accountId: 'act_1',
    });
    expect(result).toEqual({
      kind: 'ok',
      explanation: response().explanation,
      cached: true,
    });
  });

  it('🔴 guardrail que dispara (200 + failed) vira `failed`, nao erro de sistema', async () => {
    apiFetch.mockResolvedValue(
      ok(response({ status: 'failed', reason: 'cost_cap', explanation: null })),
    );

    const result = await explainMetricAction(FILTERS, TARGET);
    expect(result).toEqual({ kind: 'failed', reason: 'cost_cap' });
  });

  it('falha de transporte vira `error` com mensagem por status', async () => {
    apiFetch.mockResolvedValue({ ok: false, status: 502, data: null });
    expect(await explainMetricAction(FILTERS, TARGET)).toEqual({
      kind: 'error',
      message: 'Nao foi possivel falar com o servico de IA agora.',
    });

    apiFetch.mockResolvedValue({ ok: false, status: 401, data: null });
    expect((await explainMetricAction(FILTERS, TARGET)) as { message: string }).toMatchObject({
      kind: 'error',
    });
  });

  it('canal desconhecido nao chama a API', async () => {
    const result = await explainMetricAction(FILTERS, { ...TARGET, channelId: 'nope' });
    expect(result.kind).toBe('error');
    expect(apiFetch).not.toHaveBeenCalled();
  });
});
