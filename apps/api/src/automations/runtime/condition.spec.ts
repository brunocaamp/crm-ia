import { evaluateCondition } from './condition';

describe('evaluateCondition', () => {
  it.each([
    ['gt', 51, 50, true],
    ['gt', 50, 50, false],
    ['gte', 50, 50, true],
    ['lt', 49, 50, true],
    ['lt', 50, 50, false],
    ['lte', 50, 50, true],
    ['eq', 50, 50, true],
    ['eq', 50.5, 50, false],
    ['neq', 51, 50, true],
    ['neq', 50, 50, false],
  ] as const)('%s(%s, %s) = %s', (operator, value, threshold, expected) => {
    expect(evaluateCondition(operator, value, threshold).met).toBe(expected);
  });

  it('eq/neq toleram ruido de ponto flutuante', () => {
    // 0.1 + 0.2 !== 0.3 em double; um alerta de "CPL igual a 0.3" nao pode
    // depender disso.
    expect(evaluateCondition('eq', 0.1 + 0.2, 0.3).met).toBe(true);
    expect(evaluateCondition('neq', 0.1 + 0.2, 0.3).met).toBe(false);
  });

  it('🔴 sem dado (null) NUNCA vira zero — condicao nao satisfeita, com motivo', () => {
    // "CPL abaixo de 50" com zero dado nao pode disparar como se estivesse otimo.
    const outcome = evaluateCondition('lt', null, 50);
    expect(outcome.met).toBe(false);
    expect(outcome.reason).toMatch(/sem dado/i);
  });

  it('valor nao-finito e tratado como ausencia', () => {
    expect(evaluateCondition('gt', Number.NaN, 1).met).toBe(false);
    expect(evaluateCondition('gt', Number.POSITIVE_INFINITY, 1).met).toBe(
      false,
    );
  });
});
