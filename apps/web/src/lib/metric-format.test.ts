import { describe, expect, it } from 'vitest';

import {
  EMPTY_VALUE,
  deltaDirection,
  deltaTone,
  formatDelta,
  formatMetricValue,
  metricDirection,
} from './metric-format';

describe('formatMetricValue', () => {
  it('formata por unidade', () => {
    expect(formatMetricValue(1234.5, 'currency')).toBe('1.234,50');
    expect(formatMetricValue(12345, 'count')).toBe('12.345');
    expect(formatMetricValue(2.3456, 'percent')).toBe('2,35%');
    expect(formatMetricValue(3.24, 'rank')).toBe('3,2');
    expect(formatMetricValue(2.1, 'ratio')).toBe('2,10x');
  });

  it('⚠️ moeda sai SEM simbolo — nao gravamos a moeda da conta (F2-T1)', () => {
    // Escrever "R$" seria inventar o dado: a conta pode estar em USD, e a
    // F2-T7 soma sem conversao. O aviso da API explica o numero.
    expect(formatMetricValue(1000, 'currency')).not.toMatch(/R\$|\$|€/);
  });

  it('null nunca vira 0 — sao coisas diferentes', () => {
    expect(formatMetricValue(null, 'currency')).toBe(EMPTY_VALUE);
    expect(formatMetricValue(Number.NaN, 'count')).toBe(EMPTY_VALUE);
    expect(formatMetricValue(0, 'count')).toBe('0');
  });
});

describe('formatDelta', () => {
  it('prefixa o sinal e mantem o percentual', () => {
    expect(formatDelta(8.234)).toBe('+8,23%');
    expect(formatDelta(-3.1)).toBe('-3,10%');
    expect(formatDelta(0)).toBe('0,00%');
  });

  it('base zero (deltaPercent null) devolve null, nao "0%" nem Infinity', () => {
    expect(formatDelta(null)).toBeNull();
    expect(formatDelta(undefined)).toBeNull();
    expect(formatDelta(Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe('deltaDirection', () => {
  it('segue o sinal do numero', () => {
    expect(deltaDirection(4)).toBe('up');
    expect(deltaDirection(-4)).toBe('down');
    expect(deltaDirection(0)).toBe('up');
  });
});

describe('deltaTone', () => {
  it('metrica comum: subir e bom', () => {
    expect(deltaTone('clicks', 'up')).toBe('positive');
    expect(deltaTone('clicks', 'down')).toBe('negative');
  });

  it('🔴 position: subir e PIORAR (menor e melhor)', () => {
    expect(metricDirection('position')).toBe('lower_is_better');
    expect(deltaTone('position', 'up')).toBe('negative');
    expect(deltaTone('position', 'down')).toBe('positive');
  });

  it('custo por unidade tambem inverte, apesar de ser `currency` como spend', () => {
    // Ler a unidade daria a resposta errada nos tres: cpc/cpm/cpa sao dinheiro,
    // mas custo POR UNIDADE subindo e ruim.
    for (const metric of ['cpc', 'cpm', 'cpa', 'cpa_reported']) {
      expect(deltaTone(metric, 'up')).toBe('negative');
    }
  });

  it('spend e neutro: investir mais nao e melhora nem piora', () => {
    expect(deltaTone('spend', 'up')).toBe('neutral');
    expect(deltaTone('spend', 'down')).toBe('neutral');
  });

  it('metrica desconhecida assume "maior e melhor"', () => {
    expect(metricDirection('metrica_nova')).toBe('higher_is_better');
    expect(deltaTone('metrica_nova', 'up')).toBe('positive');
  });
});
