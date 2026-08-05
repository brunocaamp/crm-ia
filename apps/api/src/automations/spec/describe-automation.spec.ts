import { describeAutomationSpec } from './describe-automation';
import type { AutomationSpec } from './automation-spec';

// Renderer PURO do resumo de confirmacao (F3-T4). Deterministico: mesma spec,
// mesmo texto. Prova que o texto descreve o que a spec faz (o humano confirma
// isto antes de qualquer ativacao).

function baseSpec(overrides: Partial<AutomationSpec> = {}): AutomationSpec {
  return {
    trigger: {
      type: 'cron',
      expression: '0 9 * * *',
      timezone: 'America/Sao_Paulo',
    },
    source: 'meta_ads',
    metric: 'cpa',
    condition: {
      operator: 'gt',
      threshold: 50,
      filters: { action_type: 'lead' },
    },
    action: { type: 'notify' },
    channels: ['in_app'],
    scope: {},
    ...overrides,
  };
}

describe('describeAutomationSpec', () => {
  it('descreve o exemplo do card (CPL diario, avisar no app)', () => {
    const text = describeAutomationSpec(baseSpec());
    expect(text).toContain('CPA / CPL (Meta Ads)');
    expect(text).toContain('action_type = lead');
    expect(text).toContain('todo dia as 9h');
    expect(text).toContain('passar de 50');
    expect(text).toContain('avisar voce no app');
  });

  it('e deterministico (mesma spec -> mesmo texto)', () => {
    const spec = baseSpec();
    expect(describeAutomationSpec(spec)).toBe(describeAutomationSpec(spec));
  });

  it('humaniza cron semanal', () => {
    const text = describeAutomationSpec(
      baseSpec({ trigger: { type: 'cron', expression: '0 8 * * 1' } }),
    );
    expect(text).toContain('toda segunda-feira as 8h');
  });

  it('humaniza minutos e horario com minutos', () => {
    expect(
      describeAutomationSpec(
        baseSpec({ trigger: { type: 'cron', expression: '*/15 * * * *' } }),
      ),
    ).toContain('a cada 15 minutos');
    expect(
      describeAutomationSpec(
        baseSpec({ trigger: { type: 'cron', expression: '30 9 * * *' } }),
      ),
    ).toContain('todo dia as 9h30');
  });

  it('cai em fallback honesto para cron incomum', () => {
    const text = describeAutomationSpec(
      baseSpec({ trigger: { type: 'cron', expression: '5 4 1 12 *' } }),
    );
    expect(text).toContain('cron `5 4 1 12 *`');
  });

  it('descreve gatilho de evento', () => {
    const text = describeAutomationSpec(
      baseSpec({
        trigger: { type: 'event', eventType: 'datasource.connection.broken' },
      }),
    );
    expect(text).toContain('quando uma conexao de dados quebrar');
  });

  it('sufixa % para metrica percentual e usa o operador certo', () => {
    const text = describeAutomationSpec(
      baseSpec({
        metric: 'ctr',
        source: 'meta_ads',
        condition: { operator: 'lt', threshold: 2.5 },
      }),
    );
    expect(text).toContain('CTR (Meta Ads)');
    expect(text).toContain('ficar abaixo de 2,5%');
  });

  it('rende canais multiplos e escopo', () => {
    const text = describeAutomationSpec(
      baseSpec({
        channels: ['in_app', 'email'],
        scope: { projectId: 'p-1' },
      }),
    );
    expect(text).toContain('no app e por e-mail');
    expect(text).toContain('escopo: projeto p-1');
  });

  it('descreve criacao de tarefa e webhook', () => {
    expect(
      describeAutomationSpec(
        baseSpec({
          action: { type: 'create_task', title: 'Rever campanha' },
          channels: [],
        }),
      ),
    ).toContain('criar a tarefa "Rever campanha"');
    expect(
      describeAutomationSpec(
        baseSpec({
          action: { type: 'webhook', url: 'https://x.test/hook' },
          channels: [],
        }),
      ),
    ).toContain('chamar o webhook configurado');
  });
});
