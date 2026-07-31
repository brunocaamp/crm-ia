import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';

import type { AgentStopReason, MetricExplanation as Explanation } from '@/lib/explain-types';
import { MetricExplanation, type ExplainState } from './metric-explanation';

const explanation: Explanation = {
  summary: 'O investimento subiu porque a campanha 123 dobrou o gasto.',
  factors: [
    {
      dimension: 'campaign_id',
      entity: '123',
      direction: 'increase',
      evidence: 'spend 1400 vs 700 no periodo anterior',
    },
  ],
  confidence: 'high',
  sources: ['meta_ads'],
  caveats: ['Somado sem conversao de moeda — contas em moedas diferentes.'],
};

function renderCard(state: ExplainState) {
  return render(
    <MetricExplanation
      id="exp-1"
      metricLabel="Investimento"
      channelLabel="Meta Ads"
      state={state}
      onRetry={vi.fn()}
      onClose={vi.fn()}
    />,
  );
}

describe('MetricExplanation', () => {
  it('investigando: anuncia o trabalho sem inventar "consultando campanhas"', () => {
    renderCard({ kind: 'loading' });
    expect(screen.getByRole('status')).toHaveTextContent('Investigando os numeros');
  });

  it('mostra resumo, fator (com ID, nunca nome) e confianca', () => {
    renderCard({ kind: 'ok', explanation, cached: false });
    expect(screen.getByText(/a campanha 123 dobrou o gasto/i)).toBeInTheDocument();
    expect(screen.getByText(/campaign_id 123/)).toBeInTheDocument();
    expect(screen.getByText('Confianca alta')).toBeInTheDocument();
  });

  it('as ressalvas viajam JUNTO do resumo, nunca escondidas', () => {
    renderCard({ kind: 'ok', explanation, cached: false });
    expect(
      screen.getByText('Somado sem conversao de moeda — contas em moedas diferentes.'),
    ).toBeInTheDocument();
  });

  it('run cacheado avisa que a resposta foi reaproveitada', () => {
    renderCard({ kind: 'ok', explanation, cached: true });
    expect(screen.getByText(/reaproveitada/i)).toBeInTheDocument();
  });

  it('🔴 cada motivo de guardrail vira um texto proprio (nao um erro generico)', () => {
    const cases: Array<[AgentStopReason, RegExp]> = [
      ['cost_cap', /teto de custo/i],
      ['timeout', /tempo limite/i],
      ['tools_unavailable', /ferramentas de metricas estao indisponiveis/i],
    ];
    for (const [reason, matcher] of cases) {
      const { unmount } = renderCard({ kind: 'failed', reason });
      expect(screen.getByRole('alert')).toHaveTextContent(matcher);
      unmount();
    }
  });

  it('erro de sistema usa o alerta de erro', () => {
    renderCard({ kind: 'error', message: 'Nao foi possivel falar com o servico de IA agora.' });
    expect(screen.getByRole('alert')).toHaveTextContent('Nao foi possivel falar');
  });

  it('e uma region rotulada e recebe o foco ao abrir', () => {
    renderCard({ kind: 'ok', explanation, cached: false });
    const region = screen.getByRole('region', {
      name: /Explicacao de Investimento em Meta Ads/i,
    });
    expect(region).toBeInTheDocument();
    expect(region).toHaveFocus();
  });

  it('nao tem violacoes de acessibilidade em nenhum estado', async () => {
    for (const state of [
      { kind: 'loading' } as const,
      { kind: 'ok', explanation, cached: false } as const,
      { kind: 'failed', reason: 'cost_cap' } as const,
      { kind: 'error', message: 'x' } as const,
    ]) {
      const { container, unmount } = renderCard(state);
      expect(await axe(container)).toHaveNoViolations();
      unmount();
    }
  });
});
