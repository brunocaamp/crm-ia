import type { AdapterContext } from '../../adapter.interface';
import type { EtlHttpClient, EtlRequestOptions } from '../../etl-http.client';
import { isMetaRateLimitError } from '../meta/graph';
import {
  daysInWindow,
  InstagramAdapterError,
  InstagramSourceAdapter,
  normalizeInstagramUserId,
} from './instagram.adapter';

const DAY_MS = 24 * 3600 * 1000;
const IG_USER_ID = '17841400000000000';

// Janela de 2 dias TERMINANDO AGORA (o gauge de seguidores so entra em janela
// recente — ver o teste dedicado).
function recentWindow(days = 2) {
  const end = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  return {
    start: new Date(end - days * DAY_MS),
    end: new Date(end),
    granularity: 'day' as const,
  };
}

function build(responses: unknown[] = []) {
  const calls: EtlRequestOptions[] = [];
  const request = jest.fn((options: EtlRequestOptions) => {
    calls.push(options);
    return Promise.resolve(responses.shift() ?? { data: [] });
  });
  const accessToken = jest.fn(() => Promise.resolve('TOKEN-SECRETO'));
  const warn = jest.fn();

  const context: AdapterContext = {
    tenantId: 'tenant-A',
    accountId: IG_USER_ID,
    window: recentWindow(),
    http: { request } as unknown as EtlHttpClient,
    credentials: { accessToken },
    logger: { log: jest.fn(), warn },
  };
  return {
    adapter: new InstagramSourceAdapter(),
    context,
    calls,
    warn,
    accessToken,
  };
}

const MEDIA_NODE = {
  id: '17895695668004550',
  timestamp: '2026-06-01T14:23:11+0000',
  insights: { data: [{ name: 'reach', values: [{ value: 900 }] }] },
};

function mediaPage(nodes: unknown[], after?: string) {
  return {
    data: nodes,
    paging: after
      ? { cursors: { after }, next: 'https://graph.facebook.com/...' }
      : { cursors: { after: 'cursor-final-que-nao-deve-ser-seguido' } },
  };
}

describe('InstagramSourceAdapter', () => {
  const savedEnv = { ...process.env };
  beforeEach(() => {
    process.env.META_GRAPH_BASE_URL = 'https://graph.example/v21.0';
    process.env.INSTAGRAM_LEVELS = 'account';
    process.env.INSTAGRAM_PERIOD_METRICS = 'likes';
    process.env.INSTAGRAM_SERIES_METRICS = 'reach,impressions';
  });
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('serie diaria: UMA chamada cobre a janela inteira', async () => {
    process.env.INSTAGRAM_PERIOD_METRICS = '';
    const { adapter, context, calls } = build();
    context.window = recentWindow(3);

    await adapter.fetch(context);

    const series = calls.filter((c) => c.params?.period === 'day');
    expect(series).toHaveLength(1);
    expect(series[0].url).toBe(
      `https://graph.example/v21.0/${IG_USER_ID}/insights`,
    );
    expect(series[0].params?.metric).toBe('reach,impressions');
    expect(series[0].params?.metric_type).toBeUndefined();
  });

  // O agregado do Graph vem sem `end_time` e cobre a janela inteira: virar serie
  // diaria custa uma chamada por dia. E o unico custo que escala com a janela.
  it('agregado de periodo: UMA chamada por dia, com metric_type=total_value', async () => {
    process.env.INSTAGRAM_SERIES_METRICS = '';
    const { adapter, context, calls } = build();
    context.window = recentWindow(3);

    await adapter.fetch(context);

    const period = calls.filter((c) => c.params?.metric_type === 'total_value');
    expect(period).toHaveLength(3);
    // Janelas de um dia, encadeadas.
    const since = period.map((c) => Number(c.params?.since));
    expect(since[1] - since[0]).toBe(DAY_MS / 1000);
  });

  it('janela grande demais fica com os dias MAIS RECENTES', async () => {
    process.env.INSTAGRAM_SERIES_METRICS = '';
    process.env.INSTAGRAM_MAX_PERIOD_DAYS = '2';
    const { adapter, context, calls } = build();
    context.window = recentWindow(10);

    await adapter.fetch(context);

    const period = calls.filter((c) => c.params?.metric_type === 'total_value');
    expect(period).toHaveLength(2);
    const last = Number(period[1].params?.until) * 1000;
    expect(last).toBe(context.window.end.getTime());
  });

  // ✅ CRITERIO "cache evita estourar o limite": o limite do IG escala com as
  // impressoes da conta, entao conta pequena tem orcamento minusculo. O TTL
  // longo em TODA chamada e a primeira linha de defesa.
  it('CRITERIO: toda chamada leva TTL de cache longo', async () => {
    process.env.INSTAGRAM_CACHE_TTL_SECONDS = '21600';
    process.env.INSTAGRAM_LEVELS = 'account,media';
    const { adapter, context, calls } = build();

    await adapter.fetch(context);

    expect(calls.length).toBeGreaterThan(1);
    for (const call of calls) {
      expect(call.cacheTtlSeconds).toBe(21600);
    }
  });

  // ✅ A decisao que muda a ORDEM DE GRANDEZA do consumo de cota.
  it('CRITERIO: field expansion traz as metricas dos posts na propria listagem', async () => {
    process.env.INSTAGRAM_LEVELS = 'media';
    process.env.INSTAGRAM_MEDIA_METRICS = 'reach,likes';
    const { adapter, context, calls } = build([
      mediaPage([
        MEDIA_NODE,
        { ...MEDIA_NODE, id: '2' },
        { ...MEDIA_NODE, id: '3' },
      ]),
    ]);

    const points = await adapter.fetch(context);

    // 3 posts, UMA chamada — nao 1 + 3.
    expect(calls).toHaveLength(1);
    expect(calls[0].params?.fields).toBe(
      'id,timestamp,insights.metric(reach,likes)',
    );
    expect(points).toHaveLength(3);
    // Nome/legenda nao viram dimensao, entao nem se pede.
    expect(String(calls[0].params?.fields)).not.toContain('caption');
  });

  it('pagina a midia pelo cursor `after`, sem seguir a URL de paging.next', async () => {
    process.env.INSTAGRAM_LEVELS = 'media';
    const { adapter, context, calls } = build([
      mediaPage([MEDIA_NODE], 'CURSOR-1'),
      mediaPage([{ ...MEDIA_NODE, id: '2' }]),
    ]);

    await adapter.fetch(context);

    expect(calls).toHaveLength(2);
    expect(calls[0].params?.after).toBeUndefined();
    expect(calls[1].params?.after).toBe('CURSOR-1');
    expect(calls[1].url).toBe(calls[0].url);
  });

  it('respeita o teto de paginas e AVISA que a janela ficou incompleta', async () => {
    process.env.INSTAGRAM_LEVELS = 'media';
    process.env.INSTAGRAM_MAX_MEDIA_PAGES = '2';
    const { adapter, context, calls, warn } = build([
      mediaPage([MEDIA_NODE], 'c1'),
      mediaPage([MEDIA_NODE], 'c2'),
      mediaPage([MEDIA_NODE], 'c3'),
    ]);

    await adapter.fetch(context);

    expect(calls).toHaveLength(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('INCOMPLETA'));
  });

  it('posts descartados sao contados e logados (nao somem em silencio)', async () => {
    process.env.INSTAGRAM_LEVELS = 'media';
    const { adapter, context, warn } = build([
      mediaPage([MEDIA_NODE, { id: 'sem-timestamp' }]),
    ]);

    await adapter.fetch(context);

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('1 post(s)'));
  });

  // Gauge de AGORA: carimbar o total de hoje numa data antiga seria inventar
  // historico.
  it('o total de seguidores entra em janela recente...', async () => {
    process.env.INSTAGRAM_SERIES_METRICS = '';
    process.env.INSTAGRAM_PERIOD_METRICS = '';
    const { adapter, context, calls } = build([{ followers_count: 5321 }]);

    const points = await adapter.fetch(context);

    expect(calls).toHaveLength(1);
    expect(calls[0].params?.fields).toBe('followers_count');
    expect(points).toEqual([
      {
        metric: 'followers',
        value: 5321,
        ts: new Date(context.window.end.getTime() - DAY_MS),
        dimensions: { level: 'account' },
      },
    ]);
  });

  it('...e NAO entra num backfill antigo', async () => {
    process.env.INSTAGRAM_SERIES_METRICS = '';
    process.env.INSTAGRAM_PERIOD_METRICS = '';
    const { adapter, context, calls } = build();
    context.window = {
      start: new Date('2026-03-01T00:00:00Z'),
      end: new Date('2026-03-02T00:00:00Z'),
      granularity: 'day',
    };

    const points = await adapter.fetch(context);

    expect(points).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('🔒 o token vai no header Authorization e NUNCA na query string', async () => {
    const { adapter, context, calls } = build();

    await adapter.fetch(context);

    for (const call of calls) {
      expect(call.headers?.Authorization).toBe('Bearer TOKEN-SECRETO');
      expect(JSON.stringify(call.params)).not.toContain('TOKEN-SECRETO');
      expect(Object.keys(call.params ?? {})).not.toContain('access_token');
    }
  });

  it('reconhece o rate-limit do Meta (400/403 com codigo no corpo)', async () => {
    const { adapter, context, calls } = build();

    await adapter.fetch(context);

    for (const call of calls) {
      expect(call.retryableBody).toBe(isMetaRateLimitError);
    }
  });

  it('granularidade hour e recusada com motivo claro', async () => {
    const { adapter, context, accessToken } = build();
    context.window = { ...recentWindow(), granularity: 'hour' };

    await expect(adapter.fetch(context)).rejects.toBeInstanceOf(
      InstagramAdapterError,
    );
    // Falhou ANTES de tocar o cofre.
    expect(accessToken).not.toHaveBeenCalled();
  });

  it('conta invalida falha antes de pedir o token', async () => {
    const { adapter, context, accessToken } = build();
    context.accountId = '../../me';

    await expect(adapter.fetch(context)).rejects.toBeInstanceOf(
      InstagramAdapterError,
    );
    expect(accessToken).not.toHaveBeenCalled();
  });

  it('pede o token do provider instagram_insights', async () => {
    const { adapter, context, accessToken } = build();

    await adapter.fetch(context);

    expect(accessToken).toHaveBeenCalledWith('instagram_insights');
  });
});

describe('normalizeInstagramUserId', () => {
  it('aceita o id numerico do ig-user', () => {
    expect(normalizeInstagramUserId(` ${IG_USER_ID} `)).toBe(IG_USER_ID);
  });

  // 🔒 O id entra no CAMINHO da URL: sem esta validacao, um valor forjado sairia
  // chamando outro no do Graph com o token do tenant.
  it('recusa qualquer coisa que nao seja digitos', () => {
    for (const bad of [
      '../../me',
      'me',
      'act_123',
      '17841400000000000/media',
      '',
      '178414abc',
    ]) {
      expect(() => normalizeInstagramUserId(bad)).toThrow(
        InstagramAdapterError,
      );
    }
  });
});

describe('daysInWindow', () => {
  it('lista os dias cobertos por [start, end)', () => {
    expect(
      daysInWindow(
        {
          start: new Date('2026-06-01T00:00:00Z'),
          end: new Date('2026-06-04T00:00:00Z'),
        },
        31,
      ).map((day) => day.toISOString()),
    ).toEqual([
      '2026-06-01T00:00:00.000Z',
      '2026-06-02T00:00:00.000Z',
      '2026-06-03T00:00:00.000Z',
    ]);
  });

  it('acima do teto, mantem os dias mais recentes', () => {
    const days = daysInWindow(
      {
        start: new Date('2026-06-01T00:00:00Z'),
        end: new Date('2026-06-11T00:00:00Z'),
      },
      2,
    );
    expect(days.map((day) => day.toISOString())).toEqual([
      '2026-06-09T00:00:00.000Z',
      '2026-06-10T00:00:00.000Z',
    ]);
  });
});
