import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';

import type {
  AutomationParseState,
  CreatedAutomation,
  CreateResult,
} from '@/lib/automation-types';
import type { PreviewState } from '@/lib/automation-preview-types';
import { AutomationComposer } from './automation-composer';

const PARSED: AutomationParseState = {
  status: 'parsed',
  spec: { metric: 'cpa', source: 'meta_ads' },
  summary: 'Vou checar CPA / CPL (Meta Ads) todo dia as 9h e, se passar de 50, avisar voce no app.',
  suggestedName: 'CPL alto no Meta',
  cached: false,
};

function draft(): CreatedAutomation {
  return { id: 'a-1', name: 'CPL alto no Meta', status: 'draft' };
}

function previewOk(): PreviewState {
  return {
    status: 'ok',
    preview: {
      window: { from: '2026-08-02T00:00:00.000Z', to: '2026-08-06T00:00:00.000Z', days: 4 },
      trigger: {
        kind: 'cron',
        expression: '0 9 * * *',
        timezone: 'UTC',
        eventType: null,
        simulated: 2,
        total: 2,
        truncated: false,
      },
      timeline: [
        {
          scheduledAt: '2026-08-04T09:00:00.000Z',
          window: { from: '2026-08-02T00:00:00.000Z', to: '2026-08-03T00:00:00.000Z' },
          observedValue: null,
          conditionMet: false,
          outcome: 'skipped',
          reason: 'sem dado na janela avaliada (ausencia nao e zero)',
          summary: 'CPA / CPL (Meta Ads): sem dado na janela avaliada.',
          action: null,
        },
        {
          scheduledAt: '2026-08-05T09:00:00.000Z',
          window: { from: '2026-08-03T00:00:00.000Z', to: '2026-08-04T00:00:00.000Z' },
          observedValue: 75,
          conditionMet: true,
          outcome: 'would_act',
          reason: null,
          summary: 'CPA / CPL (Meta Ads) ficou em 75 e passou de 50.',
          action: { type: 'notify', disposition: 'pending' },
        },
      ],
      summary: {
        triggers: 2,
        conditionMet: 1,
        actions: 1,
        dispositions: { executed: 0, pending: 1, suggested: 0, unsupported: 0 },
        skipped: { 'sem dado na janela avaliada (ausencia nao e zero)': 1 },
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
      caveats: ['Nada foi executado: nenhuma notificacao, e-mail ou tarefa saiu daqui.'],
    },
  };
}

function renderComposer(
  opts: {
    canActivate?: boolean;
    parse?: AutomationParseState;
    create?: CreateResult;
    activate?: CreateResult;
    preview?: PreviewState;
  } = {},
) {
  const parseAction = vi.fn(async () => opts.parse ?? PARSED);
  const createAction = vi.fn(
    async (): Promise<CreateResult> => opts.create ?? { ok: true, automation: draft() },
  );
  const activateAction = vi.fn(
    async (): Promise<CreateResult> =>
      opts.activate ?? { ok: true, automation: { ...draft(), status: 'active' } },
  );
  const previewSpecAction = vi.fn(
    async (): Promise<PreviewState> => opts.preview ?? previewOk(),
  );
  const previewAutomationAction = vi.fn(
    async (): Promise<PreviewState> => opts.preview ?? previewOk(),
  );
  render(
    <AutomationComposer
      canActivate={opts.canActivate ?? false}
      parseAction={parseAction}
      createAction={createAction}
      activateAction={activateAction}
      previewSpecAction={previewSpecAction}
      previewAutomationAction={previewAutomationAction}
    />,
  );
  return {
    parseAction,
    createAction,
    activateAction,
    previewSpecAction,
    previewAutomationAction,
  };
}

async function type(text: string) {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText(/descreva a automacao/i), text);
  return user;
}

describe('AutomationComposer', () => {
  it('nao traduz com frase muito curta (botao desabilitado)', () => {
    renderComposer();
    expect(screen.getByRole('button', { name: /traduzir automacao/i })).toBeDisabled();
  });

  it('traduz e mostra o resumo deterministico + nome sugerido; confirmar cria rascunho', async () => {
    const { parseAction, createAction } = renderComposer();
    const user = await type('me avise se o CPL do meta passar de 50');

    await user.click(screen.getByRole('button', { name: /traduzir automacao/i }));

    expect(await screen.findByText(/Confira antes de criar/i)).toBeInTheDocument();
    expect(screen.getByText(/todo dia as 9h/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/nome da automacao/i)).toHaveValue('CPL alto no Meta');
    expect(parseAction).toHaveBeenCalledWith('me avise se o CPL do meta passar de 50');

    await user.click(screen.getByRole('button', { name: /confirmar e criar rascunho/i }));

    expect(await screen.findByText(/Rascunho criado/i)).toBeInTheDocument();
    expect(createAction).toHaveBeenCalledWith({
      name: 'CPL alto no Meta',
      spec: PARSED.status === 'parsed' ? PARSED.spec : {},
    });
  });

  it('frase ambigua: mostra o pedido de esclarecimento, nao cria nada', async () => {
    const { createAction } = renderComposer({
      parse: {
        status: 'needs_clarification',
        question: 'Qual metrica devo monitorar e a partir de qual valor?',
        cached: false,
      },
    });
    const user = await type('faca algo com meus dados');
    await user.click(screen.getByRole('button', { name: /traduzir automacao/i }));

    expect(await screen.findByText(/Preciso de um detalhe/i)).toBeInTheDocument();
    expect(screen.getByText(/Qual metrica devo monitorar/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /confirmar e criar/i })).not.toBeInTheDocument();
    expect(createAction).not.toHaveBeenCalled();
  });

  it('spec invalida: lista os erros da validacao (F3-T3)', async () => {
    const { createAction } = renderComposer({
      parse: { status: 'invalid', errors: ['metrica desconhecida: xyz'] },
    });
    const user = await type('monitore a metrica xyz');
    await user.click(screen.getByRole('button', { name: /traduzir automacao/i }));

    expect(await screen.findByText(/nao consegui montar uma automacao valida/i)).toBeInTheDocument();
    expect(screen.getByText(/metrica desconhecida: xyz/i)).toBeInTheDocument();
    expect(createAction).not.toHaveBeenCalled();
  });

  it('guardrail: run failed vira motivo, nao erro de sistema', async () => {
    renderComposer({ parse: { status: 'failed', reason: 'timeout' } });
    const user = await type('uma frase qualquer');
    await user.click(screen.getByRole('button', { name: /traduzir automacao/i }));

    expect(await screen.findByText(/A traducao nao concluiu/i)).toBeInTheDocument();
    expect(screen.getByText(/tempo limite/i)).toBeInTheDocument();
  });

  it('manager pode ativar apos criar; a ativacao e um passo separado', async () => {
    const { activateAction } = renderComposer({ canActivate: true });
    const user = await type('me avise se o CPL passar de 50');
    await user.click(screen.getByRole('button', { name: /traduzir automacao/i }));
    await user.click(await screen.findByRole('button', { name: /confirmar e criar rascunho/i }));

    const activateBtn = await screen.findByRole('button', { name: /ativar agora/i });
    await user.click(activateBtn);

    expect(await screen.findByText(/Automacao ativada/i)).toBeInTheDocument();
    expect(activateAction).toHaveBeenCalledWith('a-1');
  });

  it('sem permissao de ativar: rascunho fica para um gestor', async () => {
    renderComposer({ canActivate: false });
    const user = await type('me avise se o CPL passar de 50');
    await user.click(screen.getByRole('button', { name: /traduzir automacao/i }));
    await user.click(await screen.findByRole('button', { name: /confirmar e criar rascunho/i }));

    expect(await screen.findByText(/Pode ser ativada por um gestor/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /ativar agora/i })).not.toBeInTheDocument();
  });

  // --- Sandbox / preview (F3-T7) --------------------------------------------

  it('🔒 simular ANTES de confirmar nao cria nada', async () => {
    const { previewSpecAction, createAction } = renderComposer();
    const user = await type('me avise se o CPL passar de 50');
    await user.click(screen.getByRole('button', { name: /traduzir automacao/i }));
    await user.click(
      await screen.findByRole('button', { name: /ver o que teria acontecido/i }),
    );

    expect(await screen.findByText(/O que teria acontecido em 4 dias/i)).toBeInTheDocument();
    expect(previewSpecAction).toHaveBeenCalledWith(PARSED.status === 'parsed' ? PARSED.spec : {});
    // O passo de confirmacao continua sendo do humano: simular nao o pula.
    expect(createAction).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /confirmar e criar rascunho/i })).toBeInTheDocument();
  });

  it('a linha do tempo mostra o numero, o texto do aviso e o motivo de nao agir', async () => {
    renderComposer();
    const user = await type('me avise se o CPL passar de 50');
    await user.click(screen.getByRole('button', { name: /traduzir automacao/i }));
    await user.click(
      await screen.findByRole('button', { name: /ver o que teria acontecido/i }),
    );

    expect(await screen.findByText(/2 disparos simulados/i)).toBeInTheDocument();
    expect(screen.getByText(/a condicao teria batido uma vez/i)).toBeInTheDocument();
    expect(screen.getByText(/teria ficado esperando aprovacao/i)).toBeInTheDocument();
    // 🔴 Ausencia de dado aparece como "sem dado" com o motivo — nunca como 0.
    expect(screen.getByText('sem dado')).toBeInTheDocument();
    expect(screen.getByText(/ausencia nao e zero/i)).toBeInTheDocument();
    expect(screen.getByText(/ficou em 75 e passou de 50/i)).toBeInTheDocument();
  });

  it('🔴 simular o RASCUNHO antes de ativar nao ativa nada', async () => {
    const { previewAutomationAction, activateAction } = renderComposer({ canActivate: true });
    const user = await type('me avise se o CPL passar de 50');
    await user.click(screen.getByRole('button', { name: /traduzir automacao/i }));
    await user.click(await screen.findByRole('button', { name: /confirmar e criar rascunho/i }));
    await user.click(
      await screen.findByRole('button', { name: /ver o que teria acontecido/i }),
    );

    expect(
      await screen.findByRole('heading', { name: /o que teria acontecido em/i }),
    ).toBeInTheDocument();
    expect(previewAutomationAction).toHaveBeenCalledWith('a-1');
    expect(activateAction).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /ativar agora/i })).toBeInTheDocument();
  });

  it('quem nao pode ativar ainda pode simular (olhar nao e autorizar)', async () => {
    renderComposer({ canActivate: false });
    const user = await type('me avise se o CPL passar de 50');
    await user.click(screen.getByRole('button', { name: /traduzir automacao/i }));
    await user.click(await screen.findByRole('button', { name: /confirmar e criar rascunho/i }));

    expect(
      await screen.findByRole('button', { name: /ver o que teria acontecido/i }),
    ).toBeEnabled();
  });

  it('spec que nao pode ser simulada mostra os erros que ensinam a corrigir', async () => {
    renderComposer({
      preview: {
        status: 'invalid',
        errors: ['cpa exige action_type fixado no filtro'],
      },
    });
    const user = await type('me avise se o CPA passar de 50');
    await user.click(screen.getByRole('button', { name: /traduzir automacao/i }));
    await user.click(
      await screen.findByRole('button', { name: /ver o que teria acontecido/i }),
    );

    expect(await screen.findByText(/nao pode ser simulada/i)).toBeInTheDocument();
    expect(screen.getByText(/action_type fixado/i)).toBeInTheDocument();
  });

  it('sem violacoes de acessibilidade no estado de confirmacao', async () => {
    const { container } = render(
      <AutomationComposer
        canActivate
        parseAction={vi.fn(async () => PARSED)}
        createAction={vi.fn(async () => ({ ok: true, automation: draft() }) as CreateResult)}
        activateAction={vi.fn(async () => ({ ok: true, automation: draft() }) as CreateResult)}
        previewSpecAction={vi.fn(async () => previewOk())}
        previewAutomationAction={vi.fn(async () => previewOk())}
      />,
    );
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/descreva a automacao/i), 'me avise se o CPL passar de 50');
    await user.click(screen.getByRole('button', { name: /traduzir automacao/i }));
    await screen.findByText(/Confira antes de criar/i);

    await waitFor(async () => {
      expect(await axe(container)).toHaveNoViolations();
    });
  });
});
