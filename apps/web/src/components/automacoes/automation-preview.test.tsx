import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { axe } from 'vitest-axe';

import type {
  AutomationPreview,
  PreviewState,
} from '@/lib/automation-preview-types';
import { AutomationPreviewPanel } from './automation-preview';

function preview(overrides: Partial<AutomationPreview> = {}): AutomationPreview {
  return {
    window: {
      from: '2026-08-02T00:00:00.000Z',
      to: '2026-08-06T00:00:00.000Z',
      days: 4,
    },
    trigger: {
      kind: 'cron',
      expression: '0 9 * * *',
      timezone: 'UTC',
      eventType: null,
      simulated: 1,
      total: 1,
      truncated: false,
    },
    timeline: [
      {
        scheduledAt: '2026-08-05T09:00:00.000Z',
        window: {
          from: '2026-08-03T00:00:00.000Z',
          to: '2026-08-04T00:00:00.000Z',
        },
        observedValue: 75,
        conditionMet: true,
        outcome: 'would_act',
        reason: null,
        summary: 'CPA / CPL (Meta Ads) ficou em 75 e passou de 50.',
        action: { type: 'notify', disposition: 'pending' },
      },
    ],
    summary: {
      triggers: 1,
      conditionMet: 1,
      actions: 1,
      dispositions: { executed: 0, pending: 1, suggested: 0, unsupported: 0 },
      skipped: {},
      estimatedCostUsd: 0,
      costCapUsdPerRun: 0.1,
    },
    policy: {
      actionType: 'notify',
      risk: 'low',
      level: 'approve',
      minApproverRole: 'operator',
      clamped: false,
    },
    killSwitch: { stopped: false, reason: null },
    warnings: [],
    caveats: ['Nada foi executado: nenhuma notificacao saiu daqui.'],
    ...overrides,
  };
}

function renderPanel(state: PreviewState | null, loading = false) {
  return render(
    <AutomationPreviewPanel state={state} loading={loading} headingId="h" />,
  );
}

describe('AutomationPreviewPanel', () => {
  it('sem resultado e sem espera, nao renderiza nada', () => {
    const { container } = renderPanel(null);
    expect(container).toBeEmptyDOMElement();
  });

  it('o estado de espera e anunciado, sem inventar progresso por disparo', () => {
    renderPanel(null, true);
    // A API nao e streaming e nao emite evento por disparo (regra da F1-T7):
    // um "avaliando o dia 3 de 30" seria microinteracao inventada.
    expect(screen.getByRole('status')).toHaveTextContent(/simulando a automacao/i);
  });

  it('resume o periodo e diz onde a acao PARARIA', () => {
    renderPanel({ status: 'ok', preview: preview() });
    expect(screen.getByText(/1 disparo simulado/i)).toBeInTheDocument();
    expect(screen.getByText(/teria ficado esperando aprovacao/i)).toBeInTheDocument();
  });

  it('🔴 ausencia de dado nunca aparece como zero', () => {
    renderPanel({
      status: 'ok',
      preview: preview({
        timeline: [
          {
            scheduledAt: '2026-08-05T09:00:00.000Z',
            window: {
              from: '2026-08-03T00:00:00.000Z',
              to: '2026-08-04T00:00:00.000Z',
            },
            observedValue: null,
            conditionMet: false,
            outcome: 'skipped',
            reason: 'sem dado na janela avaliada (ausencia nao e zero)',
            summary: 'CPA / CPL (Meta Ads): sem dado na janela avaliada.',
            action: null,
          },
        ],
        summary: {
          triggers: 1,
          conditionMet: 0,
          actions: 0,
          dispositions: { executed: 0, pending: 0, suggested: 0, unsupported: 0 },
          skipped: { 'sem dado na janela avaliada (ausencia nao e zero)': 1 },
          estimatedCostUsd: 0,
          costCapUsdPerRun: 0.1,
        },
      }),
    });

    expect(screen.getByText('sem dado')).toBeInTheDocument();
    expect(screen.queryByText('0')).not.toBeInTheDocument();
    expect(screen.getByText(/a condicao nao teria batido nenhuma vez/i)).toBeInTheDocument();
  });

  it('agendamento sem disparo diz isso no resumo, sem tabela vazia', () => {
    renderPanel({
      status: 'ok',
      preview: preview({
        timeline: [],
        summary: {
          triggers: 0,
          conditionMet: 0,
          actions: 0,
          dispositions: { executed: 0, pending: 0, suggested: 0, unsupported: 0 },
          skipped: {},
          estimatedCostUsd: 0,
          costCapUsdPerRun: 0.1,
        },
      }),
    });
    expect(
      screen.getByText(/O agendamento nao teria disparado nenhuma vez/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('corte por cadencia e dito na tela (nunca silencioso)', () => {
    renderPanel({
      status: 'ok',
      preview: preview({
        trigger: {
          kind: 'cron',
          expression: '*/15 * * * *',
          timezone: 'UTC',
          eventType: null,
          simulated: 200,
          total: null,
          truncated: true,
        },
      }),
    });
    expect(screen.getByText(/mostrando os 200 mais recentes/i)).toBeInTheDocument();
  });

  it('kill switch ligado avisa que nada rodaria de qualquer forma', () => {
    renderPanel({
      status: 'ok',
      preview: preview({
        killSwitch: { stopped: true, reason: 'incidente em apuracao' },
      }),
    });
    expect(screen.getByText(/incidente em apuracao/i)).toBeInTheDocument();
  });

  it('avisos do numero (F2-T7) aparecem junto do resultado', () => {
    renderPanel({
      status: 'ok',
      preview: preview({ warnings: ['spend somado sem conversao de moeda'] }),
    });
    expect(screen.getByText(/sem conversao de moeda/i)).toBeInTheDocument();
  });

  it('spec invalida mostra a lista de erros; falha de rede mostra a mensagem', () => {
    const { unmount } = renderPanel({
      status: 'invalid',
      errors: ['cpa exige action_type fixado'],
    });
    expect(screen.getByText(/action_type fixado/i)).toBeInTheDocument();
    unmount();

    renderPanel({ status: 'error', message: 'Sessao expirada. Entre novamente.' });
    expect(screen.getByText(/sessao expirada/i)).toBeInTheDocument();
  });

  it('sem violacoes de acessibilidade com a linha do tempo na tela', async () => {
    const { container } = renderPanel({ status: 'ok', preview: preview() });
    await waitFor(async () => {
      expect(await axe(container)).toHaveNoViolations();
    });
  });
});
