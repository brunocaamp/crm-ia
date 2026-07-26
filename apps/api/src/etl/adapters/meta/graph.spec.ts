import { isMetaRateLimitError, metaGraphBaseUrl, toDayRange } from './graph';

describe('isMetaRateLimitError', () => {
  // O Meta responde rate-limit com HTTP 400/403 + codigo no corpo. Sem
  // reconhecer isso, o framework trataria espera como falha definitiva.
  it('reconhece os codigos de rate-limit (inclusive a faixa de BUC)', () => {
    for (const code of [4, 17, 32, 613, 80000, 80004, 80014]) {
      expect(isMetaRateLimitError({ error: { code } })).toBe(true);
    }
  });

  it('erro de negocio comum NAO vira retry (100 = parametro invalido)', () => {
    expect(isMetaRateLimitError({ error: { code: 100 } })).toBe(false);
    expect(isMetaRateLimitError({ error: { code: 190 } })).toBe(false);
    expect(isMetaRateLimitError({ error: { code: 79999 } })).toBe(false);
    expect(isMetaRateLimitError({ error: { code: 80015 } })).toBe(false);
  });

  it('payload estranho nao explode e nao vira retry', () => {
    for (const payload of [null, undefined, 'texto', 42, {}, { error: null }]) {
      expect(isMetaRateLimitError(payload)).toBe(false);
    }
  });
});

describe('toDayRange', () => {
  it('converte [start, end) exclusivo para o intervalo inclusivo do Meta', () => {
    expect(
      toDayRange({
        start: new Date('2026-05-01T00:00:00Z'),
        end: new Date('2026-05-02T00:00:00Z'),
      }),
    ).toEqual({ since: '2026-05-01', until: '2026-05-01' });
  });

  it('janela de varios dias mantem os dois extremos', () => {
    expect(
      toDayRange({
        start: new Date('2026-05-01T00:00:00Z'),
        end: new Date('2026-05-04T00:00:00Z'),
      }),
    ).toEqual({ since: '2026-05-01', until: '2026-05-03' });
  });

  // null (nao excecao): quem escolhe a mensagem e o tipo do erro e o adapter —
  // e o nome do erro que o sanitizeReason do runner reconhece.
  it('janela vazia devolve null, nao um intervalo invertido', () => {
    const instant = new Date('2026-05-01T00:00:00Z');
    expect(toDayRange({ start: instant, end: instant })).toBeNull();
  });
});

describe('metaGraphBaseUrl', () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('usa a env quando existe (e o mesmo host para Ads e Instagram)', () => {
    process.env.META_GRAPH_BASE_URL = 'https://graph.example/v21.0';
    expect(metaGraphBaseUrl()).toBe('https://graph.example/v21.0');
  });

  it('sem env, cai no Graph de producao', () => {
    delete process.env.META_GRAPH_BASE_URL;
    expect(metaGraphBaseUrl()).toContain('graph.facebook.com');
  });
});
