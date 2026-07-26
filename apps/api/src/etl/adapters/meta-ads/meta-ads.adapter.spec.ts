import type { AdapterContext } from '../../adapter.interface';
import type { EtlHttpClient, EtlRequestOptions } from '../../etl-http.client';
import {
  isMetaRateLimitError,
  MetaAdsAdapterError,
  MetaAdsSourceAdapter,
  normalizeAdAccountId,
  toTimeRange,
} from './meta-ads.adapter';
import type { MetaInsightsResponse } from './meta-insights.normalizer';

const WINDOW = {
  start: new Date('2026-05-01T00:00:00.000Z'),
  end: new Date('2026-05-03T00:00:00.000Z'),
  granularity: 'day' as const,
};

function page(
  rows: Record<string, unknown>[],
  after?: string,
): MetaInsightsResponse {
  return {
    data: rows,
    // O Meta so manda `paging.next` quando ha proxima pagina.
    paging: after
      ? { cursors: { after }, next: 'https://graph.facebook.com/...' }
      : { cursors: { after: 'cursor-final-que-nao-deve-ser-seguido' } },
  };
}

// Monta o contexto que o runner entregaria, com um EtlHttpClient de mentira que
// registra cada chamada.
function build(responses: MetaInsightsResponse[]) {
  const calls: EtlRequestOptions[] = [];
  const request = jest.fn((options: EtlRequestOptions) => {
    calls.push(options);
    const next = responses.shift() ?? page([]);
    return Promise.resolve(next);
  });
  const accessToken = jest.fn(() => Promise.resolve('TOKEN-SECRETO'));
  const warn = jest.fn();

  const context: AdapterContext = {
    tenantId: 'tenant-A',
    accountId: '100200300400500',
    window: WINDOW,
    http: { request } as unknown as EtlHttpClient,
    credentials: { accessToken },
    logger: { log: jest.fn(), warn },
  };
  return {
    adapter: new MetaAdsSourceAdapter(),
    context,
    calls,
    warn,
    accessToken,
  };
}

const ROW = {
  date_start: '2026-05-01',
  campaign_id: 'c1',
  adset_id: 'a1',
  ad_id: 'x1',
  impressions: '100',
};

describe('MetaAdsSourceAdapter', () => {
  const savedEnv = { ...process.env };
  beforeEach(() => {
    process.env.META_GRAPH_BASE_URL = 'https://graph.example/v21.0';
    process.env.META_ADS_LEVELS = 'campaign';
  });
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('chama /act_<id>/insights por nivel, no dominio configurado', async () => {
    process.env.META_ADS_LEVELS = 'account,campaign,adset,ad';
    const { adapter, context, calls } = build([]);

    await adapter.fetch(context);

    expect(calls).toHaveLength(4);
    expect(calls.map((c) => c.params?.level)).toEqual([
      'account',
      'campaign',
      'adset',
      'ad',
    ]);
    for (const call of calls) {
      expect(call.url).toBe(
        'https://graph.example/v21.0/act_100200300400500/insights',
      );
      expect(call.source).toBe('meta_ads');
      expect(call.tenantId).toBe('tenant-A');
    }
  });

  // FIELD SELECTION: o criterio "reduzir chamadas" do card.
  it('pede so os campos do nivel — e nenhum campo de NOME', async () => {
    process.env.META_ADS_LEVELS = 'account,ad';
    const { adapter, context, calls } = build([]);

    await adapter.fetch(context);

    const [account, ad] = calls.map((c) => String(c.params?.fields));
    expect(account).not.toContain('campaign_id');
    expect(ad).toContain('campaign_id');
    expect(ad).toContain('adset_id');
    expect(ad).toContain('ad_id');
    for (const fields of [account, ad]) {
      expect(fields).toContain('spend');
      expect(fields).toContain('cost_per_action_type');
      // Nome nao vira dimensao (idempotencia), entao nem se pede.
      expect(fields).not.toContain('_name');
    }
  });

  it('a janela [start, end) vira time_range INCLUSIVO + time_increment diario', async () => {
    const { adapter, context, calls } = build([]);

    await adapter.fetch(context);

    expect(calls[0].params?.time_range).toBe(
      JSON.stringify({ since: '2026-05-01', until: '2026-05-02' }),
    );
    expect(calls[0].params?.time_increment).toBe(1);
  });

  // 🔒 O ponto de seguranca mais importante do arquivo.
  it('o token vai no header Authorization e NUNCA na query string', async () => {
    const { adapter, context, calls } = build([]);

    await adapter.fetch(context);

    expect(calls[0].headers?.Authorization).toBe('Bearer TOKEN-SECRETO');
    expect(JSON.stringify(calls[0].params)).not.toContain('TOKEN-SECRETO');
    expect(Object.keys(calls[0].params ?? {})).not.toContain('access_token');
    expect(calls[0].url).not.toContain('TOKEN-SECRETO');
  });

  it('pagina pelo cursor `after`, sem seguir a URL de paging.next', async () => {
    const { adapter, context, calls } = build([
      page([ROW], 'CURSOR-1'),
      page([{ ...ROW, campaign_id: 'c2' }]),
    ]);

    const points = await adapter.fetch(context);

    expect(calls).toHaveLength(2);
    expect(calls[0].params?.after).toBeUndefined();
    expect(calls[1].params?.after).toBe('CURSOR-1');
    // A URL nunca muda: sempre a nossa base, nunca a que veio na resposta.
    expect(calls[1].url).toBe(calls[0].url);
    expect(points).toHaveLength(2);
  });

  it('cursor sem `paging.next` encerra a paginacao (nao roda em circulo)', async () => {
    const { adapter, context, calls } = build([page([ROW])]);

    await adapter.fetch(context);

    expect(calls).toHaveLength(1);
  });

  it('respeita o teto de paginas e AVISA que a janela ficou incompleta', async () => {
    process.env.META_ADS_MAX_PAGES = '2';
    const { adapter, context, calls, warn } = build([
      page([ROW], 'c1'),
      page([ROW], 'c2'),
      page([ROW], 'c3'),
    ]);

    await adapter.fetch(context);

    expect(calls).toHaveLength(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('INCOMPLETA'));
  });

  it('linhas descartadas sao contadas e logadas (nao somem em silencio)', async () => {
    const { adapter, context, warn } = build([
      page([ROW, { date_start: '2026-05-01', impressions: '7' }]),
    ]);

    await adapter.fetch(context);

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('1 linha(s)'));
  });

  it('granularidade hour e recusada com motivo claro', async () => {
    const { adapter, context, accessToken } = build([]);
    context.window = { ...WINDOW, granularity: 'hour' };

    await expect(adapter.fetch(context)).rejects.toBeInstanceOf(
      MetaAdsAdapterError,
    );
    // Falhou ANTES de tocar o cofre.
    expect(accessToken).not.toHaveBeenCalled();
  });

  it('conta invalida falha antes de pedir o token', async () => {
    const { adapter, context, accessToken } = build([]);
    context.accountId = '../../me';

    await expect(adapter.fetch(context)).rejects.toBeInstanceOf(
      MetaAdsAdapterError,
    );
    expect(accessToken).not.toHaveBeenCalled();
  });

  it('pede o token do provider meta_ads (o tenant quem amarra e o runner)', async () => {
    const { adapter, context, accessToken } = build([]);

    await adapter.fetch(context);

    expect(accessToken).toHaveBeenCalledWith('meta_ads');
  });
});

describe('normalizeAdAccountId', () => {
  it('aceita as duas formas que o Meta usa', () => {
    expect(normalizeAdAccountId('100200300400500')).toBe('act_100200300400500');
    expect(normalizeAdAccountId('act_100200300400500')).toBe(
      'act_100200300400500',
    );
    expect(normalizeAdAccountId('  act_123  ')).toBe('act_123');
  });

  // 🔒 O accountId vem de DTO de usuario e entra no CAMINHO da URL: sem esta
  // validacao, um id forjado sairia chamando outro endpoint do Graph com o
  // token do tenant no header.
  it('recusa qualquer coisa que nao seja act_<numero>', () => {
    for (const bad of [
      '../../me',
      'act_123/../me',
      'me',
      'act_',
      'act_12a',
      'https://evil.example',
      '',
    ]) {
      expect(() => normalizeAdAccountId(bad)).toThrow(MetaAdsAdapterError);
    }
  });
});

describe('toTimeRange', () => {
  it('converte [start, end) exclusivo para o intervalo inclusivo do Meta', () => {
    expect(
      toTimeRange({
        start: new Date('2026-05-01T00:00:00Z'),
        end: new Date('2026-05-02T00:00:00Z'),
      }),
    ).toEqual({ since: '2026-05-01', until: '2026-05-01' });
  });

  it('janela vazia e erro, nao um intervalo invertido silencioso', () => {
    const instant = new Date('2026-05-01T00:00:00Z');
    expect(() => toTimeRange({ start: instant, end: instant })).toThrow(
      MetaAdsAdapterError,
    );
  });
});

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
