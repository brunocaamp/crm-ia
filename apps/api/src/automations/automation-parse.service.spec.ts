import {
  AutomationParseService,
  type AutomationParseResult,
} from './automation-parse.service';
import type {
  AiClientService,
  AutomationParseAgentInput,
  AutomationParseAgentResult,
  ParsedAutomationSpecRaw,
} from '../ai-client/ai-client.service';

// Unit do orquestrador do parser (F3-T4). O agente e mockado (como a F2-T11
// prova a mecanica, nao a qualidade do LLM). Prova: o tenant e o catalogo vao
// para o cliente; a saida crua vira um dos quatro desfechos; a spec do LLM
// passa pela validacao F3-T3 antes de virar `parsed`.

function rawSpec(
  overrides: Partial<ParsedAutomationSpecRaw> = {},
): ParsedAutomationSpecRaw {
  return {
    trigger: {
      type: 'cron',
      expression: '0 9 * * *',
      timezone: 'America/Sao_Paulo',
    },
    source: 'meta_ads',
    metric: 'spend',
    condition: { operator: 'gt', threshold: 100 },
    action: { type: 'notify', message: 'gasto alto' },
    channels: ['in_app'],
    scope: {},
    ...overrides,
  };
}

class FakeAiClient {
  calls: { tenantId: string; input: AutomationParseAgentInput }[] = [];
  constructor(private readonly result: AutomationParseAgentResult) {}
  parseAutomation(
    tenantId: string,
    input: AutomationParseAgentInput,
  ): Promise<AutomationParseAgentResult> {
    this.calls.push({ tenantId, input });
    return Promise.resolve(this.result);
  }
}

function completed(
  over: Partial<AutomationParseAgentResult>,
): AutomationParseAgentResult {
  return {
    runId: 'run-1',
    status: 'completed',
    reason: null,
    cached: false,
    kind: 'spec',
    spec: rawSpec(),
    suggestedName: 'Gasto alto',
    clarification: null,
    ...over,
  };
}

function makeService(result: AutomationParseAgentResult): {
  service: AutomationParseService;
  ai: FakeAiClient;
} {
  const ai = new FakeAiClient(result);
  const service = new AutomationParseService(ai as unknown as AiClientService);
  return { service, ai };
}

describe('AutomationParseService', () => {
  it('spec valida -> parsed com resumo humano; tenant e catalogo vao ao cliente', async () => {
    const { service, ai } = makeService(completed({}));

    const result = await service.parse(
      'tenant-A',
      'me avise se o gasto passar de 100',
    );

    expect(result.status).toBe('parsed');
    const parsed = result as Extract<
      AutomationParseResult,
      { status: 'parsed' }
    >;
    expect(parsed.spec.metric).toBe('spend');
    expect(parsed.summary).toContain('Investimento (Meta Ads)');
    expect(parsed.summary).toContain('passar de 100');
    expect(parsed.suggestedName).toBe('Gasto alto');

    // O tenant do contexto e o catalogo (do registro) foram passados adiante.
    expect(ai.calls[0].tenantId).toBe('tenant-A');
    expect(ai.calls[0].input.catalog.length).toBeGreaterThan(0);
    expect(ai.calls[0].input.catalog.some((c) => c.id === 'spend')).toBe(true);
    expect(ai.calls[0].input.utterance).toContain('gasto');
  });

  it('clarification -> needs_clarification com a pergunta', async () => {
    const { service } = makeService(
      completed({
        kind: 'clarification',
        spec: null,
        clarification: 'Qual metrica?',
      }),
    );

    const result = await service.parse('t', 'faca algo');

    expect(result.status).toBe('needs_clarification');
    expect(
      (
        result as Extract<
          AutomationParseResult,
          { status: 'needs_clarification' }
        >
      ).question,
    ).toBe('Qual metrica?');
  });

  it('spec que nao passa na validacao F3-T3 -> invalid com erros', async () => {
    const { service } = makeService(
      completed({ spec: rawSpec({ metric: 'bogus_metric' }) }),
    );

    const result = await service.parse('t', 'monitore a metrica inexistente');

    expect(result.status).toBe('invalid');
    const invalid = result as Extract<
      AutomationParseResult,
      { status: 'invalid' }
    >;
    expect(invalid.errors.join(' ')).toMatch(/desconhecida|bogus_metric/);
  });

  it('fonte que nao emite a metrica -> invalid (cross-check com o registro)', async () => {
    // gsc nao emite 'spend' (so meta/google ads).
    const { service } = makeService(
      completed({ spec: rawSpec({ source: 'gsc', metric: 'spend' }) }),
    );

    const result = await service.parse('t', 'gasto do search console');
    expect(result.status).toBe('invalid');
  });

  it('run que falhou (guardrail) -> failed com o motivo', async () => {
    const { service } = makeService({
      runId: 'run-x',
      status: 'failed',
      reason: 'timeout',
      cached: false,
      kind: null,
      spec: null,
      suggestedName: null,
      clarification: null,
    });

    const result = await service.parse('t', 'qualquer coisa');
    expect(result.status).toBe('failed');
    expect(
      (result as Extract<AutomationParseResult, { status: 'failed' }>).reason,
    ).toBe('timeout');
  });
});
