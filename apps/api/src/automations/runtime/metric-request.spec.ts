import type { AutomationSpec } from '../spec/automation-spec';
import { assertRunnable, buildMetricRequest } from './metric-request';

function spec(overrides: Partial<AutomationSpec> = {}): AutomationSpec {
  return {
    trigger: { type: 'cron', expression: '0 9 * * *' },
    source: 'meta_ads',
    metric: 'spend',
    condition: {
      operator: 'gt',
      threshold: 100,
      filters: { level: 'account' },
    },
    action: { type: 'notify', message: 'alto' },
    channels: ['in_app'],
    scope: {},
    ...overrides,
  };
}

describe('buildMetricRequest', () => {
  const now = new Date('2026-08-05T09:13:00Z');

  it('avalia so dias COMPLETOS: janela termina na meia-noite UTC de hoje', () => {
    // Comparar meio dia em curso com um limiar diario dispararia alarme pela
    // metade do numero.
    const request = buildMetricRequest(spec(), now);
    expect(request.to.toISOString()).toBe('2026-08-05T00:00:00.000Z');
    expect(request.from.toISOString()).toBe('2026-08-04T00:00:00.000Z');
  });

  it('windowDays da spec recua a janela', () => {
    const request = buildMetricRequest(
      spec({
        condition: { operator: 'gt', threshold: 1, windowDays: 7 },
      }),
      now,
    );
    expect(request.from.toISOString()).toBe('2026-07-29T00:00:00.000Z');
  });

  it('leva fonte, conta do escopo, filtros e fixa a granularidade diaria', () => {
    const request = buildMetricRequest(
      spec({ scope: { accountId: 'act_1' } }),
      now,
    );
    expect(request.source).toBe('meta_ads');
    expect(request.accountId).toBe('act_1');
    expect(request.granularity).toBe('day');
    expect(request.filters).toEqual({ level: 'account' });
  });
});

describe('assertRunnable', () => {
  it('aceita uma spec que a camada semantica consegue planejar', () => {
    expect(() => assertRunnable(spec())).not.toThrow();
  });

  it('🔴 recusa CPL sem action_type fixado, com a mensagem da F2-T7', () => {
    // Sem esta checagem a automacao ficaria `active` e falharia em TODA
    // execucao — o gestor so descobriria pelo ledger de runs.
    expect(() =>
      assertRunnable(
        spec({
          metric: 'cpa',
          condition: {
            operator: 'gt',
            threshold: 50,
            filters: { level: 'account' },
          },
        }),
      ),
    ).toThrow(/action_type/);
  });

  it('recusa metrica sem `level` fixado (contagem dupla entre niveis)', () => {
    expect(() =>
      assertRunnable(spec({ condition: { operator: 'gt', threshold: 1 } })),
    ).toThrow(/level/);
  });

  it('aceita CPL completo (level + action_type)', () => {
    expect(() =>
      assertRunnable(
        spec({
          metric: 'cpa',
          condition: {
            operator: 'gt',
            threshold: 50,
            filters: { level: 'account', action_type: 'lead' },
          },
        }),
      ),
    ).not.toThrow();
  });
});
