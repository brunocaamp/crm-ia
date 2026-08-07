import {
  AUTOMATION_ACTION_SINK,
  EventAutomationActionSink,
  type AutomationActionRequest,
  type AutomationActionSink,
} from './automation-action.sink';
import { AutomationsModule } from './automations.module';
import { PreviewActionSink } from './preview-action.sink';
import { RunBudget } from './runtime/guardrails';
import type { AutomationSpec } from './spec/automation-spec';

// 🔒 O ponto critico da F3-T7: a garantia de que o preview e 100% inocuo.
//
// Estes testes nao verificam "o sink escolheu nao entregar" — verificam que ele
// NAO TEM COMO entregar. A diferenca importa: um comportamento se muda com um
// `if`; uma lista de dependencias vazia se muda com uma revisao de codigo.

const SPEC: AutomationSpec = {
  trigger: { type: 'cron', expression: '0 9 * * *' },
  source: 'meta_ads',
  metric: 'spend',
  condition: { operator: 'gt', threshold: 100 },
  action: { type: 'notify' },
  channels: ['in_app', 'email'],
  scope: {},
};

function request(runId: string): AutomationActionRequest {
  return {
    tenantId: 'tenant-A',
    automationId: 'auto-1',
    runId,
    spec: SPEC,
    observedValue: 150,
    window: {
      from: '2026-08-01T00:00:00.000Z',
      to: '2026-08-02T00:00:00.000Z',
    },
    summary: 'Investimento (Meta Ads) ficou em 150 e passou de 100.',
  };
}

describe('PreviewActionSink', () => {
  it('🔒 nao tem NENHUMA dependencia: nao ha como entregar nada daqui', () => {
    // Aridade zero = o construtor nao recebe EventPublisher, EMAIL_SENDER,
    // CardsService, NotificationsService nem TenantDbService. Se um dia alguem
    // injetar qualquer coisa aqui, este teste quebra e a revisao acontece.
    expect(PreviewActionSink.length).toBe(0);
    expect(new PreviewActionSink()).toBeInstanceOf(PreviewActionSink);
  });

  it('🔒 NAO responde pelo token do sink real (nem por acidente)', () => {
    // Trocar o binding silenciaria as automacoes de verdade — as acoes seriam
    // "registradas" e nunca entregues. A leitura e estatica: so os metadados do
    // modulo, sem instanciar nada.
    const providers = (Reflect.getMetadata('providers', AutomationsModule) ??
      []) as unknown[];

    const binding = providers.find(
      (provider): provider is { provide: string; useClass: unknown } =>
        typeof provider === 'object' &&
        provider !== null &&
        (provider as { provide?: unknown }).provide === AUTOMATION_ACTION_SINK,
    );
    expect(binding?.useClass).toBe(EventAutomationActionSink);
    expect(providers).not.toContain(PreviewActionSink);
  });

  it('registra o pedido na ordem e nunca reporta entrega', () => {
    const recorder = new PreviewActionSink();
    // Despachado pelo TIPO da interface: o mesmo contrato que o executor real
    // percorre, só com uma implementação que não tem como entregar.
    const sink: AutomationActionSink = recorder;
    const budget = new RunBudget(0.1);

    return Promise.all([
      sink.dispatch(request('run-1'), budget),
      sink.dispatch(request('run-2'), budget),
    ]).then((outcomes) => {
      expect(recorder.recorded.map((r) => r.runId)).toEqual(['run-1', 'run-2']);
      for (const outcome of outcomes) {
        // `delivered` alimenta a auditoria: dizer `true` aqui seria mentir
        // sobre um efeito que nao existiu.
        expect(outcome.delivered).toBe(false);
        expect(outcome.costUsd).toBe(0);
        expect(outcome.detail).toMatch(/dry-run/);
      }
    });
  });

  it('o pedido registrado carrega o texto que a pessoa VERIA', async () => {
    const recorder = new PreviewActionSink();
    const sink: AutomationActionSink = recorder;
    await sink.dispatch(request('run-1'), new RunBudget(0.1));
    expect(recorder.recorded[0].summary).toBe(
      'Investimento (Meta Ads) ficou em 150 e passou de 100.',
    );
  });
});
