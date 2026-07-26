import type { AdapterContext } from '../../adapter.interface';
import type { EtlHttpClient, EtlRequestOptions } from '../../etl-http.client';
import type { OperationBudgetService } from '../../operation-budget.service';
import { parseGoogleRetryDelaySeconds } from '../google/quota';
import {
  effectiveRange,
  GscAdapterError,
  GscSourceAdapter,
  missingDays,
  normalizeSiteUrl,
} from './gsc.adapter';
import type { GscQueryResponse } from './gsc.normalizer';

const SITE = 'https://exemplo.com.br/';
const WINDOW = {
  start: new Date('2026-06-10T00:00:00.000Z'),
  end: new Date('2026-06-12T00:00:00.000Z'),
  granularity: 'day' as const,
};

function row(date: string, key?: string) {
  return {
    keys: key === undefined ? [date] : [date, key],
    clicks: 12,
    impressions: 340,
    ctr: 0.0352941,
    position: 8.4,
  };
}

function build(
  responses: GscQueryResponse[] = [],
  options: { budgetOk?: boolean } = {},
) {
  const calls: EtlRequestOptions[] = [];
  const request = jest.fn((opts: EtlRequestOptions) => {
    calls.push(opts);
    return Promise.resolve(responses.shift() ?? { rows: [] });
  });
  const accessToken = jest.fn(() => Promise.resolve('TOKEN-SECRETO'));
  // Guarda as mensagens tipadas: alguns testes checam o CONTEUDO do aviso, nao
  // so que ele aconteceu.
  const warnings: string[] = [];
  const warn = jest.fn((message: string) => {
    warnings.push(message);
  });
  const consume = jest.fn(() => Promise.resolve(options.budgetOk ?? true));
  const budget = { consume } as unknown as OperationBudgetService;

  const context: AdapterContext = {
    tenantId: 'tenant-A',
    accountId: SITE,
    window: { ...WINDOW },
    http: { request } as unknown as EtlHttpClient,
    credentials: { accessToken },
    logger: { log: jest.fn(), warn },
  };
  return {
    adapter: new GscSourceAdapter(budget),
    context,
    calls,
    warn,
    warnings,
    accessToken,
    consume,
  };
}

function body(options: EtlRequestOptions): Record<string, unknown> {
  return options.data as Record<string, unknown>;
}

describe('GscSourceAdapter', () => {
  const savedEnv = { ...process.env };
  beforeEach(() => {
    process.env.GSC_BASE_URL = 'https://sc.example/webmasters/v3';
    process.env.GSC_DIMENSION_SETS = 'query';
    process.env.GSC_LOOKBACK_DAYS = '5';
  });
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('chama searchAnalytics/query por POST, com a propriedade ENCODADA no path', async () => {
    const { adapter, context, calls } = build();

    await adapter.fetch(context);

    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toBe(
      'https://sc.example/webmasters/v3/sites/https%3A%2F%2Fexemplo.com.br%2F/searchAnalytics/query',
    );
    expect(calls[0].source).toBe('gsc');
    expect(calls[0].tenantId).toBe('tenant-A');
  });

  // ✅ O CORACAO DO CARD: o GSC fecha o dado com dias de atraso, entao a janela
  // pedida ao provedor e MAIOR que a do job. Sem isso, o dia que voltou vazio
  // nunca mais seria puxado — buraco permanente.
  it('CRITERIO: a janela pedida ao GSC recua GSC_LOOKBACK_DAYS', async () => {
    const { adapter, context, calls } = build();

    await adapter.fetch(context);

    expect(body(calls[0]).startDate).toBe('2026-06-05'); // 10/06 - 5 dias
    expect(body(calls[0]).endDate).toBe('2026-06-11'); // fim exclusivo -> inclusivo
  });

  it('cada dimension set e uma CONSULTA separada (nao o produto cartesiano)', async () => {
    process.env.GSC_DIMENSION_SETS = 'site,query,page';
    const { adapter, context, calls } = build();

    await adapter.fetch(context);

    expect(calls).toHaveLength(3);
    expect(calls.map((call) => body(call).dimensions)).toEqual([
      ['date'],
      ['date', 'query'],
      ['date', 'page'],
    ]);
    // Nenhuma consulta pede query E page juntas: seria toda query x toda pagina.
    for (const call of calls) {
      expect(body(call).dimensions).not.toEqual(['date', 'query', 'page']);
    }
  });

  it('dataState default e `final`; `all` e escolha explicita', async () => {
    const { adapter, context, calls } = build();
    await adapter.fetch(context);
    expect(body(calls[0]).dataState).toBe('final');

    process.env.GSC_DATA_STATE = 'all';
    const segunda = build();
    await segunda.adapter.fetch(segunda.context);
    expect(body(segunda.calls[0]).dataState).toBe('all');

    // Valor invalido nao vira dataState invalido: cai no default.
    process.env.GSC_DATA_STATE = 'talvez';
    const terceira = build();
    await terceira.adapter.fetch(terceira.context);
    expect(body(terceira.calls[0]).dataState).toBe('final');
  });

  it('pagina por startRow e para quando a pagina vem incompleta', async () => {
    process.env.GSC_PAGE_SIZE = '2';
    const { adapter, context, calls } = build([
      { rows: [row('2026-06-10', 'a'), row('2026-06-10', 'b')] },
      { rows: [row('2026-06-11', 'c')] },
    ]);

    const points = await adapter.fetch(context);

    expect(calls).toHaveLength(2);
    expect(body(calls[0]).startRow).toBe(0);
    expect(body(calls[1]).startRow).toBe(2);
    expect(points).toHaveLength(3 * 4); // 3 linhas x 4 metricas
  });

  it('respeita o teto de linhas e AVISA que a cauda ficou de fora', async () => {
    process.env.GSC_PAGE_SIZE = '2';
    process.env.GSC_MAX_ROWS = '2';
    const { adapter, context, calls, warn } = build([
      { rows: [row('2026-06-10', 'a'), row('2026-06-10', 'b')] },
      { rows: [row('2026-06-10', 'c')] },
    ]);

    await adapter.fetch(context);

    expect(calls).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cauda longa'));
  });

  it('linhas descartadas sao contadas e logadas (nao somem em silencio)', async () => {
    const { adapter, context, warn } = build([
      { rows: [row('2026-06-10', 'a'), { keys: ['2026-06-10'] }] },
    ]);

    await adapter.fetch(context);

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('1 linha(s)'));
  });

  // Defasagem visivel: sem este log, um dia sem dado parece bug ou coleta vazia.
  it('avisa quais dias da janela nao vieram (provavel defasagem)', async () => {
    const { adapter, context, warnings } = build([
      { rows: [row('2026-06-10', 'a')] },
    ]);

    await adapter.fetch(context);

    const aviso = warnings.find((message) => message.includes('defasagem'));
    expect(aviso).toBeDefined();
    // 10/06 veio; 11/06 nao.
    expect(aviso).toContain('2026-06-11');
    expect(aviso).not.toContain('2026-06-10,');
  });

  it('nao avisa defasagem quando a janela veio completa', async () => {
    const { adapter, context, warnings } = build([
      { rows: [row('2026-06-10', 'a'), row('2026-06-11', 'b')] },
    ]);

    await adapter.fetch(context);

    expect(warnings.some((message) => message.includes('defasagem'))).toBe(
      false,
    );
  });

  it('CRITERIO: orcamento diario esgotado impede a chamada, com motivo claro', async () => {
    process.env.GSC_DAILY_OPERATIONS_BUDGET = '10';
    const { adapter, context, calls, consume } = build([], { budgetOk: false });

    await expect(adapter.fetch(context)).rejects.toBeInstanceOf(
      GscAdapterError,
    );
    expect(consume).toHaveBeenCalledWith('gsc', 10);
    expect(calls).toHaveLength(0);
  });

  it('sem GSC_DAILY_OPERATIONS_BUDGET o contador fica desligado (cota alta)', async () => {
    const { adapter, context, consume } = build();

    await adapter.fetch(context);

    expect(consume).toHaveBeenCalledWith('gsc', 0);
  });

  it('🔒 o token vai no header e NUNCA no corpo ou na query', async () => {
    const { adapter, context, calls } = build();

    await adapter.fetch(context);

    expect(calls[0].headers?.Authorization).toBe('Bearer TOKEN-SECRETO');
    expect(JSON.stringify(calls[0].data)).not.toContain('TOKEN-SECRETO');
    expect(calls[0].params).toBeUndefined();
    expect(calls[0].url).not.toContain('TOKEN-SECRETO');
  });

  it('cabeia o retryDelay do corpo e um cache longo', async () => {
    process.env.GSC_CACHE_TTL_SECONDS = '21600';
    const { adapter, context, calls } = build();

    await adapter.fetch(context);

    expect(calls[0].retryDelayFromBody).toBe(parseGoogleRetryDelaySeconds);
    expect(calls[0].cacheTtlSeconds).toBe(21600);
  });

  it('granularidade hour e recusada com motivo claro', async () => {
    const { adapter, context, accessToken } = build();
    context.window = { ...WINDOW, granularity: 'hour' };

    await expect(adapter.fetch(context)).rejects.toBeInstanceOf(
      GscAdapterError,
    );
    // Falhou ANTES de tocar o cofre.
    expect(accessToken).not.toHaveBeenCalled();
  });

  it('propriedade invalida falha antes de pedir o token', async () => {
    const { adapter, context, accessToken } = build();
    context.accountId = 'ftp://exemplo.com/';

    await expect(adapter.fetch(context)).rejects.toBeInstanceOf(
      GscAdapterError,
    );
    expect(accessToken).not.toHaveBeenCalled();
  });

  it('pede o token do provider gsc', async () => {
    const { adapter, context, accessToken } = build();

    await adapter.fetch(context);

    expect(accessToken).toHaveBeenCalledWith('gsc');
  });
});

describe('normalizeSiteUrl', () => {
  it('aceita as duas formas de propriedade do GSC', () => {
    expect(normalizeSiteUrl(' sc-domain:Exemplo.com.br ')).toBe(
      'sc-domain:exemplo.com.br',
    );
    expect(normalizeSiteUrl('https://exemplo.com.br/')).toBe(
      'https://exemplo.com.br/',
    );
  });

  // A mesma propriedade escrita de duas formas viraria duas series.
  it('normaliza a barra final da forma de prefixo', () => {
    expect(normalizeSiteUrl('https://exemplo.com.br')).toBe(
      'https://exemplo.com.br/',
    );
    expect(normalizeSiteUrl('https://exemplo.com.br/loja')).toBe(
      'https://exemplo.com.br/loja/',
    );
  });

  // 🔒 O valor entra no CAMINHO da URL: query string, fragmento e credencial
  // embutida sao removidos na reconstrucao, e o que nao for propriedade valida
  // nem passa.
  it('descarta query, fragmento e credencial embutida', () => {
    expect(normalizeSiteUrl('https://exemplo.com.br/?a=1#x')).toBe(
      'https://exemplo.com.br/',
    );
    expect(() => normalizeSiteUrl('https://user:senha@exemplo.com/')).toThrow(
      GscAdapterError,
    );
  });

  it('recusa qualquer coisa que nao seja propriedade do GSC', () => {
    for (const bad of [
      '../../sites',
      'exemplo.com.br',
      'ftp://exemplo.com/',
      'sc-domain:',
      'sc-domain:nao_tem_ponto',
      'javascript:alert(1)',
      '',
    ]) {
      expect(() => normalizeSiteUrl(bad)).toThrow(GscAdapterError);
    }
  });
});

describe('effectiveRange', () => {
  it('recua o inicio e converte o fim exclusivo em inclusivo', () => {
    expect(effectiveRange(WINDOW, 5)).toEqual({
      startDate: '2026-06-05',
      endDate: '2026-06-11',
    });
  });

  it('lookback 0 pede exatamente a janela do job', () => {
    expect(effectiveRange(WINDOW, 0)).toEqual({
      startDate: '2026-06-10',
      endDate: '2026-06-11',
    });
  });

  it('janela vazia e erro, nao um intervalo invertido silencioso', () => {
    const instant = new Date('2026-06-10T00:00:00Z');
    expect(() => effectiveRange({ start: instant, end: instant }, 5)).toThrow(
      GscAdapterError,
    );
  });
});

describe('missingDays', () => {
  const point = (day: string) => ({
    metric: 'clicks',
    value: 1,
    ts: new Date(`${day}T00:00:00.000Z`),
    dimensions: {},
  });

  it('lista os dias da janela do JOB que nao vieram', () => {
    expect(missingDays(WINDOW, [point('2026-06-10')])).toEqual(['2026-06-11']);
    expect(missingDays(WINDOW, [])).toEqual(['2026-06-10', '2026-06-11']);
  });

  it('janela completa nao tem dia faltando', () => {
    expect(
      missingDays(WINDOW, [point('2026-06-10'), point('2026-06-11')]),
    ).toEqual([]);
  });

  // O lookback traz dias ANTES da janela: eles nao contam como faltando nem
  // atrapalham a checagem.
  it('dias do lookback (fora da janela) nao entram na conta', () => {
    expect(
      missingDays(WINDOW, [
        point('2026-06-05'),
        point('2026-06-10'),
        point('2026-06-11'),
      ]),
    ).toEqual([]);
  });
});
