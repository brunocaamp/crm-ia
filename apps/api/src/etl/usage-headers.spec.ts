import { parseUsageRatio } from './usage-headers';

describe('parseUsageRatio', () => {
  it('le o x-app-usage do Meta e pega o pior percentual', () => {
    const ratio = parseUsageRatio({
      'x-app-usage': JSON.stringify({
        call_count: 20,
        total_time: 95,
        total_cputime: 10,
      }),
    });
    expect(ratio).toBeCloseTo(0.95);
  });

  it('varre o business-use-case-usage (mapa de arrays)', () => {
    const ratio = parseUsageRatio({
      'x-business-use-case-usage': JSON.stringify({
        '123': [{ call_count: 12, total_cputime: 88 }],
      }),
    });
    expect(ratio).toBeCloseTo(0.88);
  });

  it('combina familias diferentes pelo pior caso', () => {
    const ratio = parseUsageRatio({
      'x-app-usage': JSON.stringify({ call_count: 10 }),
      'x-ad-account-usage': JSON.stringify({ acc_id_util_pct: 70 }),
    });
    expect(ratio).toBeCloseTo(0.7);
  });

  it('le os headers genericos ratelimit-limit/remaining', () => {
    expect(
      parseUsageRatio({ 'ratelimit-limit': '100', 'ratelimit-remaining': '5' }),
    ).toBeCloseTo(0.95);
    expect(
      parseUsageRatio({
        'x-ratelimit-limit': '200',
        'x-ratelimit-remaining': '200',
      }),
    ).toBeCloseTo(0);
  });

  it('sem headers de uso => null (nao bloqueia)', () => {
    expect(parseUsageRatio({})).toBeNull();
    expect(parseUsageRatio({ 'content-type': 'application/json' })).toBeNull();
  });

  it('JSON podre => null em vez de explodir (e so telemetria)', () => {
    expect(parseUsageRatio({ 'x-app-usage': 'nao-e-json' })).toBeNull();
  });

  it('JSON podre avisa o chamador (a guarda ficou sem sinal)', () => {
    const vistos: string[] = [];
    parseUsageRatio({ 'x-app-usage': '{quebrado' }, (h) => vistos.push(h));
    expect(vistos).toEqual(['x-app-usage']);
  });

  it('IGNORA campos que sao SEGUNDOS, nao percentual', () => {
    // `reset_time_duration` e `estimated_time_to_regain_access` vem em segundos
    // nos mesmos payloads. Tratar todo numero como percentual pausaria um
    // tenant saudavel — 300s viraria "300% consumido".
    expect(
      parseUsageRatio({
        'x-ad-account-usage': JSON.stringify({
          acc_id_util_pct: 10,
          reset_time_duration: 300,
        }),
      }),
    ).toBeCloseTo(0.1);

    expect(
      parseUsageRatio({
        'x-business-use-case-usage': JSON.stringify({
          '123': [{ call_count: 5, estimated_time_to_regain_access: 120 }],
        }),
      }),
    ).toBeCloseTo(0.05);
  });

  it('payload so com campos de tempo => null (nada de percentual a ler)', () => {
    expect(
      parseUsageRatio({
        'x-ad-account-usage': JSON.stringify({ reset_time_duration: 600 }),
      }),
    ).toBeNull();
  });

  it('limite zero nao vira divisao por zero', () => {
    expect(
      parseUsageRatio({ 'ratelimit-limit': '0', 'ratelimit-remaining': '0' }),
    ).toBeNull();
  });
});
