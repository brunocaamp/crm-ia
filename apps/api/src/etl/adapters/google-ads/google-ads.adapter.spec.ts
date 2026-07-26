import type { AdapterContext } from '../../adapter.interface';
import type { EtlHttpClient, EtlRequestOptions } from '../../etl-http.client';
import type { OperationBudgetService } from '../../operation-budget.service';
import {
  GoogleAdsAdapterError,
  GoogleAdsSourceAdapter,
  normalizeCustomerId,
  parseGoogleAdsRetryDelaySeconds,
  toDateRange,
} from './google-ads.adapter';
import type { GoogleAdsSearchResponse } from './google-ads.normalizer';

const WINDOW = {
  start: new Date('2026-05-01T00:00:00.000Z'),
  end: new Date('2026-05-03T00:00:00.000Z'),
  granularity: 'day' as const,
};

const CUSTOMER_ID = '1234567890';

function page(
  rows: Record<string, unknown>[],
  nextPageToken?: string,
): GoogleAdsSearchResponse {
  return nextPageToken ? { results: rows, nextPageToken } : { results: rows };
}

const ROW = {
  campaign: { id: 'c1' },
  adGroup: { id: 'g1' },
  metrics: { impressions: '100' },
  segments: { date: '2026-05-01' },
};

// Monta o contexto que o runner entregaria, com um EtlHttpClient de mentira que
// registra cada chamada e um orcamento que sempre libera.
function build(
  responses: GoogleAdsSearchResponse[],
  options: { budgetOk?: boolean } = {},
) {
  const calls: EtlRequestOptions[] = [];
  const request = jest.fn((opts: EtlRequestOptions) => {
    calls.push(opts);
    const next = responses.shift() ?? page([]);
    return Promise.resolve(next);
  });
  const accessToken = jest.fn(() => Promise.resolve('TOKEN-SECRETO'));
  const warn = jest.fn();
  const consume = jest.fn(() => Promise.resolve(options.budgetOk ?? true));
  const budget = { consume } as unknown as OperationBudgetService;

  const context: AdapterContext = {
    tenantId: 'tenant-A',
    accountId: CUSTOMER_ID,
    window: WINDOW,
    http: { request } as unknown as EtlHttpClient,
    credentials: { accessToken },
    logger: { log: jest.fn(), warn },
  };
  return {
    adapter: new GoogleAdsSourceAdapter(budget),
    context,
    calls,
    warn,
    accessToken,
    consume,
  };
}

function body(options: EtlRequestOptions): Record<string, unknown> {
  return options.data as Record<string, unknown>;
}

describe('GoogleAdsSourceAdapter', () => {
  const savedEnv = { ...process.env };
  beforeEach(() => {
    process.env.GOOGLE_ADS_BASE_URL = 'https://ads.example/v21';
    process.env.GOOGLE_ADS_DEVELOPER_TOKEN = 'DEV-TOKEN';
    process.env.GOOGLE_ADS_LEVELS = 'campaign';
    process.env.GOOGLE_ADS_CONVERSION_BREAKDOWN = 'false';
    delete process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID;
  });
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('chama googleAds:search por POST, no dominio configurado', async () => {
    process.env.GOOGLE_ADS_LEVELS = 'account,campaign,ad_group';
    const { adapter, context, calls } = build([]);

    await adapter.fetch(context);

    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.url).toBe(
        'https://ads.example/v21/customers/1234567890/googleAds:search',
      );
      expect(call.method).toBe('POST');
      expect(call.source).toBe('google_ads');
      expect(call.tenantId).toBe('tenant-A');
    }
    expect(calls.map((c) => String(body(c).query))).toEqual([
      expect.stringContaining('FROM customer'),
      expect.stringContaining('FROM campaign'),
      expect.stringContaining('FROM ad_group'),
    ]);
  });

  it('a janela [start, end) vira BETWEEN inclusivo', async () => {
    const { adapter, context, calls } = build([]);

    await adapter.fetch(context);

    expect(String(body(calls[0]).query)).toContain(
      "BETWEEN '2026-05-01' AND '2026-05-02'",
    );
  });

  // 🔒 O ponto de seguranca mais importante do arquivo: dois segredos, os dois
  // em header.
  it('token do tenant e developer token vao em HEADER, nunca no corpo/URL', async () => {
    const { adapter, context, calls } = build([]);

    await adapter.fetch(context);

    expect(calls[0].headers?.Authorization).toBe('Bearer TOKEN-SECRETO');
    expect(calls[0].headers?.['developer-token']).toBe('DEV-TOKEN');
    const serialized = JSON.stringify(calls[0].data);
    expect(serialized).not.toContain('TOKEN-SECRETO');
    expect(serialized).not.toContain('DEV-TOKEN');
    expect(calls[0].url).not.toContain('TOKEN-SECRETO');
    expect(calls[0].params).toBeUndefined();
  });

  it('login-customer-id entra normalizado quando configurado', async () => {
    process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID = '987-654-3210';
    const { adapter, context, calls } = build([]);

    await adapter.fetch(context);

    expect(calls[0].headers?.['login-customer-id']).toBe('9876543210');
  });

  it('login-customer-id invalido falha com motivo proprio', async () => {
    process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID = 'nao-e-id';
    const { adapter, context } = build([]);

    await expect(adapter.fetch(context)).rejects.toThrow(
      'GOOGLE_ADS_LOGIN_CUSTOMER_ID',
    );
  });

  it('a 2a consulta (conversoes por categoria) so roda com o breakdown ligado', async () => {
    process.env.GOOGLE_ADS_CONVERSION_BREAKDOWN = 'true';
    const { adapter, context, calls } = build([]);

    await adapter.fetch(context);

    expect(calls).toHaveLength(2);
    expect(String(body(calls[1]).query)).toContain(
      'segments.conversion_action_category',
    );
  });

  it('pagina pelo nextPageToken, sempre contra a nossa URL', async () => {
    const { adapter, context, calls } = build([
      page([ROW], 'PAGINA-2'),
      page([{ ...ROW, campaign: { id: 'c2' } }]),
    ]);

    const points = await adapter.fetch(context);

    expect(calls).toHaveLength(2);
    expect(body(calls[0]).pageToken).toBeUndefined();
    expect(body(calls[1]).pageToken).toBe('PAGINA-2');
    expect(calls[1].url).toBe(calls[0].url);
    expect(points).toHaveLength(2);
  });

  it('sem nextPageToken a paginacao encerra (nao roda em circulo)', async () => {
    const { adapter, context, calls } = build([page([ROW])]);

    await adapter.fetch(context);

    expect(calls).toHaveLength(1);
  });

  it('respeita o teto de paginas e AVISA que a janela ficou incompleta', async () => {
    process.env.GOOGLE_ADS_MAX_PAGES = '2';
    const { adapter, context, calls, warn } = build([
      page([ROW], 't1'),
      page([ROW], 't2'),
      page([ROW], 't3'),
    ]);

    await adapter.fetch(context);

    expect(calls).toHaveLength(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('INCOMPLETA'));
  });

  it('linhas descartadas sao contadas e logadas (nao somem em silencio)', async () => {
    const { adapter, context, warn } = build([
      page([ROW, { metrics: { impressions: '7' }, segments: {} }]),
    ]);

    await adapter.fetch(context);

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('1 linha(s)'));
  });

  // ✅ CRITERIO "quotas respeitadas": o Google nao manda header de uso, entao o
  // orcamento e nosso — e ele para a chamada ANTES de sair.
  it('orcamento diario esgotado impede a chamada, com motivo claro', async () => {
    const { adapter, context, calls, consume } = build([], {
      budgetOk: false,
    });

    await expect(adapter.fetch(context)).rejects.toBeInstanceOf(
      GoogleAdsAdapterError,
    );
    expect(consume).toHaveBeenCalledWith('google_ads', 15000);
    expect(calls).toHaveLength(0);
  });

  it('GOOGLE_ADS_DAILY_OPERATIONS_BUDGET=0 pede orcamento ilimitado', async () => {
    process.env.GOOGLE_ADS_DAILY_OPERATIONS_BUDGET = '0';
    const { adapter, context, consume } = build([]);

    await adapter.fetch(context);

    expect(consume).toHaveBeenCalledWith('google_ads', 0);
  });

  it('granularidade hour e recusada com motivo claro', async () => {
    const { adapter, context, accessToken } = build([]);
    context.window = { ...WINDOW, granularity: 'hour' };

    await expect(adapter.fetch(context)).rejects.toBeInstanceOf(
      GoogleAdsAdapterError,
    );
    // Falhou ANTES de tocar o cofre.
    expect(accessToken).not.toHaveBeenCalled();
  });

  it('conta invalida falha antes de pedir o token', async () => {
    const { adapter, context, accessToken } = build([]);
    context.accountId = '../../customers/999';

    await expect(adapter.fetch(context)).rejects.toBeInstanceOf(
      GoogleAdsAdapterError,
    );
    expect(accessToken).not.toHaveBeenCalled();
  });

  it('sem developer token falha FECHADO, antes de tocar o cofre', async () => {
    delete process.env.GOOGLE_ADS_DEVELOPER_TOKEN;
    const { adapter, context, accessToken } = build([]);

    await expect(adapter.fetch(context)).rejects.toThrow(
      'GOOGLE_ADS_DEVELOPER_TOKEN',
    );
    expect(accessToken).not.toHaveBeenCalled();
  });

  it('pede o token do provider google_ads (o tenant quem amarra e o runner)', async () => {
    const { adapter, context, accessToken } = build([]);

    await adapter.fetch(context);

    expect(accessToken).toHaveBeenCalledWith('google_ads');
  });
});

describe('normalizeCustomerId', () => {
  it('aceita as duas formas que o Google usa', () => {
    expect(normalizeCustomerId('123-456-7890')).toBe('1234567890');
    expect(normalizeCustomerId('1234567890')).toBe('1234567890');
    expect(normalizeCustomerId('  123-456-7890  ')).toBe('1234567890');
  });

  // 🔒 O accountId vem de DTO de usuario e entra no CAMINHO da URL: sem esta
  // validacao, um id forjado sairia chamando outro recurso da API com o token
  // do tenant no header.
  it('recusa qualquer coisa que nao seja 10 digitos', () => {
    for (const bad of [
      '../../customers/999',
      '123456789',
      '12345678901',
      'act_123',
      'me',
      '',
      '12345678a0',
    ]) {
      expect(() => normalizeCustomerId(bad)).toThrow(GoogleAdsAdapterError);
    }
  });
});

describe('toDateRange', () => {
  it('converte [start, end) exclusivo para o intervalo inclusivo do GAQL', () => {
    expect(
      toDateRange({
        start: new Date('2026-05-01T00:00:00Z'),
        end: new Date('2026-05-02T00:00:00Z'),
      }),
    ).toEqual({ since: '2026-05-01', until: '2026-05-01' });
  });

  it('janela vazia e erro, nao um intervalo invertido silencioso', () => {
    const instant = new Date('2026-05-01T00:00:00Z');
    expect(() => toDateRange({ start: instant, end: instant })).toThrow(
      GoogleAdsAdapterError,
    );
  });
});

describe('parseGoogleAdsRetryDelaySeconds', () => {
  // ✅ CRITERIO "backoff em limite": o Google manda 429 SEM Retry-After — o
  // tempo de espera vem aninhado no corpo do erro de quota.
  it('acha o retryDelay onde quer que ele esteja no corpo', () => {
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

    expect(parseGoogleAdsRetryDelaySeconds(payload)).toBe(30);
  });

  it('com varios bloqueios declarados, fica com o pior caso', () => {
    expect(
      parseGoogleAdsRetryDelaySeconds([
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
      expect(parseGoogleAdsRetryDelaySeconds(payload)).toBeNull();
    }
  });
});
