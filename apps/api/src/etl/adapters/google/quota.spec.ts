import { parseGoogleRetryDelaySeconds } from './quota';

// Estes testes nasceram no spec do adapter Google Ads (F2-T4) e vieram para ca
// na F2-T6, junto com a funcao: `retryDelay` e do `google.rpc.RetryInfo`, que
// toda API do Google usa — nao e do Ads.

describe('parseGoogleRetryDelaySeconds', () => {
  // ✅ O Google manda 429 SEM Retry-After: o tempo de espera vem aninhado no
  // corpo do erro de cota.
  it('acha o retryDelay no formato do Google Ads (quotaErrorDetails)', () => {
    const payload = {
      error: {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        details: [
          {
            errors: [
              {
                errorCode: { quotaError: 'RESOURCE_TEMPORARILY_EXHAUSTED' },
                details: {
                  quotaErrorDetails: {
                    rateScope: 'ACCOUNT',
                    retryDelay: '30s',
                  },
                },
              },
            ],
          },
        ],
      },
    };

    expect(parseGoogleRetryDelaySeconds(payload)).toBe(30);
  });

  // A outra forma: `google.rpc.RetryInfo` solto em `error.details`, que e como
  // as demais APIs do Google (o Search Console entre elas) reportam.
  it('acha o retryDelay no formato RetryInfo padrao', () => {
    expect(
      parseGoogleRetryDelaySeconds({
        error: {
          code: 429,
          status: 'RESOURCE_EXHAUSTED',
          details: [
            {
              '@type': 'type.googleapis.com/google.rpc.RetryInfo',
              retryDelay: '12s',
            },
          ],
        },
      }),
    ).toBe(12);
  });

  it('com varios bloqueios declarados, fica com o pior caso', () => {
    expect(
      parseGoogleRetryDelaySeconds([
        { retryDelay: '5s' },
        { nested: { retryDelay: '45.5s' } },
      ]),
    ).toBeCloseTo(45.5);
  });

  it('corpo sem retryDelay utilizavel devolve null (cai no exponencial)', () => {
    for (const payload of [
      null,
      undefined,
      'texto',
      42,
      {},
      { error: { code: 429 } },
      { retryDelay: 'trinta segundos' },
      { retryDelay: '0s' },
      { retryDelay: '-3s' },
    ]) {
      expect(parseGoogleRetryDelaySeconds(payload)).toBeNull();
    }
  });
});
