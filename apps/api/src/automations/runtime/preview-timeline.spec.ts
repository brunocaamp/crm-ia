import {
  previewWindow,
  simulateCronTriggers,
  simulateTriggers,
} from './preview-timeline';
import type { AutomationSpec } from '../spec/automation-spec';

// Expansao dos disparos numa janela historica (F3-T7). PURO: sem banco, sem
// relogio implicito — todo teste passa o `now`.

const NOW = new Date('2026-08-06T14:32:00Z');

function spec(trigger: AutomationSpec['trigger']): AutomationSpec {
  return {
    trigger,
    source: 'meta_ads',
    metric: 'spend',
    condition: { operator: 'gt', threshold: 100 },
    action: { type: 'notify' },
    channels: ['in_app'],
    scope: {},
  };
}

describe('previewWindow', () => {
  it('usa dias COMPLETOS: termina na meia-noite UTC de hoje', () => {
    const window = previewWindow(5, NOW);
    expect(window.to.toISOString()).toBe('2026-08-06T00:00:00.000Z');
    expect(window.from.toISOString()).toBe('2026-08-01T00:00:00.000Z');
    expect(window.days).toBe(5);
  });

  it('aplica o teto de dias (nao simula um ano porque pediram)', () => {
    expect(previewWindow(5000, NOW).days).toBe(90);
  });

  it('nunca devolve janela vazia ou negativa', () => {
    expect(previewWindow(0, NOW).days).toBe(1);
    expect(previewWindow(-3, NOW).days).toBe(1);
  });
});

describe('simulateCronTriggers', () => {
  it('expande um cron diario na janela inteira', () => {
    const window = previewWindow(5, NOW);
    const result = simulateCronTriggers('0 9 * * *', 'UTC', window);

    expect(result.total).toBe(5);
    expect(result.truncated).toBe(false);
    expect(result.at.map((at) => at.toISOString())).toEqual([
      '2026-08-01T09:00:00.000Z',
      '2026-08-02T09:00:00.000Z',
      '2026-08-03T09:00:00.000Z',
      '2026-08-04T09:00:00.000Z',
      '2026-08-05T09:00:00.000Z',
    ]);
  });

  it('respeita o fuso do agendamento (9h em Sao Paulo = 12h UTC)', () => {
    const window = previewWindow(2, NOW);
    const result = simulateCronTriggers(
      '0 9 * * *',
      'America/Sao_Paulo',
      window,
    );
    expect(result.at.map((at) => at.toISOString())).toEqual([
      '2026-08-04T12:00:00.000Z',
      '2026-08-05T12:00:00.000Z',
    ]);
  });

  it('inclui um disparo exatamente no inicio da janela', () => {
    const window = previewWindow(3, NOW);
    const result = simulateCronTriggers('0 0 * * *', 'UTC', window);
    expect(result.at[0].toISOString()).toBe(window.from.toISOString());
  });

  it('cron sem proximo disparo nao trava nem finge que rodaria', () => {
    // 30 de fevereiro: valido na gramatica, impossivel no calendario.
    const result = simulateCronTriggers(
      '0 0 30 2 *',
      'UTC',
      previewWindow(30, NOW),
    );
    expect(result.at).toEqual([]);
    expect(result.total).toBe(0);
  });

  it('🔴 truncando, ficam os disparos MAIS RECENTES (nao os mais antigos)', () => {
    // Cadencia densa: 30 dias de um cron de 15 minutos sao ~2880 disparos.
    // A varredura e limitada; o que sobra tem de ser a cauda, que e o que
    // responde "o que aconteceu ultimamente".
    const window = previewWindow(30, NOW);
    const result = simulateCronTriggers('*/15 * * * *', 'UTC', window, 10);

    expect(result.at).toHaveLength(10);
    expect(result.truncated).toBe(true);
    // `null` = nao contamos de proposito. Estimar um total seria inventar.
    expect(result.total).toBeNull();
    expect(result.at[result.at.length - 1].toISOString()).toBe(
      window.to.toISOString(),
    );
    // Consecutivos e de 15 em 15 minutos.
    for (let i = 1; i < result.at.length; i += 1) {
      expect(result.at[i].getTime() - result.at[i - 1].getTime()).toBe(900_000);
    }
  });

  it('cabendo no teto, o resultado e exato e nao vem marcado como cortado', () => {
    const result = simulateCronTriggers(
      '0 9 * * *',
      'UTC',
      previewWindow(5, NOW),
      5,
    );
    expect(result.truncated).toBe(false);
    expect(result.total).toBe(5);
  });
});

describe('simulateTriggers', () => {
  it('gatilho por evento vira UMA avaliacao (nao ha log historico a reproduzir)', () => {
    const window = previewWindow(30, NOW);
    const result = simulateTriggers(
      spec({ type: 'event', eventType: 'metrics.ingested' }),
      window,
    );
    expect(result.at).toHaveLength(1);
    expect(result.at[0].toISOString()).toBe(window.to.toISOString());
    expect(result.truncated).toBe(false);
  });

  it('gatilho por cron delega para a expansao', () => {
    const window = previewWindow(3, NOW);
    const result = simulateTriggers(
      spec({ type: 'cron', expression: '0 9 * * *' }),
      window,
    );
    expect(result.at).toHaveLength(3);
  });
});
