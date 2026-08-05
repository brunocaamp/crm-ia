import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';

import type {
  AutomationParseState,
  CreatedAutomation,
  CreateResult,
} from '@/lib/automation-types';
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

function renderComposer(
  opts: {
    canActivate?: boolean;
    parse?: AutomationParseState;
    create?: CreateResult;
    activate?: CreateResult;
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
  render(
    <AutomationComposer
      canActivate={opts.canActivate ?? false}
      parseAction={parseAction}
      createAction={createAction}
      activateAction={activateAction}
    />,
  );
  return { parseAction, createAction, activateAction };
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

  it('sem violacoes de acessibilidade no estado de confirmacao', async () => {
    const { container } = render(
      <AutomationComposer
        canActivate
        parseAction={vi.fn(async () => PARSED)}
        createAction={vi.fn(async () => ({ ok: true, automation: draft() }) as CreateResult)}
        activateAction={vi.fn(async () => ({ ok: true, automation: draft() }) as CreateResult)}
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
