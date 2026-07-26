import {
  dayFromEndTime,
  followersPoint,
  mediaNodes,
  normalizeMediaNode,
  normalizePeriodResponse,
  normalizeSeriesResponse,
  type InstagramMediaNode,
} from './instagram-insights.normalizer';

// ✅ Criterio de aceite "normalizacao" do card F2-T5. Modulo puro, logo tudo
// aqui roda sem rede, sem banco e sem credencial.

const DAY = new Date('2026-06-02T00:00:00.000Z');

function byMetric(points: ReturnType<typeof normalizeSeriesResponse>) {
  return new Map(points.map((point) => [point.metric, point]));
}

// 🔴 A funcao de maior risco do card: errar aqui desloca a serie INTEIRA em um
// dia, e ninguem percebe olhando o numero — so comparando com a UI.
describe('dayFromEndTime', () => {
  it('end_time marca o FIM da janela de 24h: o dia e o anterior', () => {
    // Meia-noite do Pacifico expressa em UTC — a forma que o IG mais usa.
    expect(dayFromEndTime('2026-06-03T07:00:00+0000')).toEqual(DAY);
  });

  it('offset negativo explicito cai no mesmo dia', () => {
    expect(dayFromEndTime('2026-06-03T00:00:00-0700')).toEqual(DAY);
    expect(dayFromEndTime('2026-06-03T00:00:00-03:00')).toEqual(DAY);
  });

  it('offset positivo tambem: vale o relogio LOCAL, nao o instante em UTC', () => {
    // Meia-noite de 03/06 em UTC+3 e 21:00Z de 02/06. Converter para UTC antes
    // de arredondar daria 01/06; lendo o relogio de parede, sai 02/06.
    expect(dayFromEndTime('2026-06-03T00:00:00+0300')).toEqual(DAY);
  });

  it('Z e tratado como +0000', () => {
    expect(dayFromEndTime('2026-06-03T00:00:00Z')).toEqual(
      new Date('2026-06-02T00:00:00.000Z'),
    );
  });

  it('formato inesperado devolve null (nao uma data errada)', () => {
    for (const raw of [
      undefined,
      null,
      42,
      '',
      '2026-06-03',
      '2026-06-03T07:00:00',
      'ontem',
    ]) {
      expect(dayFromEndTime(raw)).toBeNull();
    }
  });
});

describe('normalizeSeriesResponse (formato 1: serie diaria)', () => {
  const RESPONSE = {
    data: [
      {
        name: 'reach',
        period: 'day',
        values: [
          { value: 1200, end_time: '2026-06-03T07:00:00+0000' },
          { value: 1350, end_time: '2026-06-04T07:00:00+0000' },
        ],
      },
      {
        name: 'impressions',
        period: 'day',
        values: [{ value: 2400, end_time: '2026-06-03T07:00:00+0000' }],
      },
    ],
  };

  it('cada valor da serie vira um ponto no seu dia', () => {
    const points = normalizeSeriesResponse(RESPONSE);

    expect(points).toHaveLength(3);
    expect(points[0]).toEqual({
      metric: 'reach',
      value: 1200,
      ts: DAY,
      dimensions: { level: 'account' },
    });
    expect(points[1].ts).toEqual(new Date('2026-06-03T00:00:00.000Z'));
  });

  // Renome DELIBERADO: `follower_count` do IG e o ganho do dia, nao o total.
  it('follower_count vira followers_gained (o nome do provedor engana)', () => {
    const points = normalizeSeriesResponse({
      data: [
        {
          name: 'follower_count',
          values: [{ value: 37, end_time: '2026-06-03T07:00:00+0000' }],
        },
      ],
    });

    expect(points[0].metric).toBe('followers_gained');
    expect(points[0].value).toBe(37);
  });

  it('valor sem end_time utilizavel e descartado (nao vira dia errado)', () => {
    const points = normalizeSeriesResponse({
      data: [{ name: 'reach', values: [{ value: 10 }, { value: 20 }] }],
    });
    expect(points).toEqual([]);
  });

  it('campo ausente e OMITIDO, nunca convertido em zero', () => {
    const points = normalizeSeriesResponse({
      data: [
        {
          name: 'reach',
          values: [{ end_time: '2026-06-03T07:00:00+0000' }],
        },
      ],
    });
    expect(points).toEqual([]);
  });

  it('payload podre nao derruba a janela', () => {
    expect(normalizeSeriesResponse({})).toEqual([]);
    expect(normalizeSeriesResponse({ data: 'nao-e-array' })).toEqual([]);
    expect(
      normalizeSeriesResponse({ data: [null, { name: 'reach', values: 'x' }] }),
    ).toEqual([]);
  });
});

describe('normalizePeriodResponse (formato 2: agregado do periodo)', () => {
  it('total_value vira um ponto no dia que o adapter pediu', () => {
    const points = byMetric(
      normalizePeriodResponse(
        {
          data: [
            { name: 'likes', period: 'day', total_value: { value: 42 } },
            { name: 'comments', period: 'day', total_value: { value: 7 } },
          ],
        },
        DAY,
      ),
    );

    expect(points.get('likes')).toEqual({
      metric: 'likes',
      value: 42,
      ts: DAY,
      dimensions: { level: 'account' },
    });
    expect(points.get('comments')?.value).toBe(7);
  });

  it('entrada sem total_value e ignorada (serie e outro formato)', () => {
    expect(
      normalizePeriodResponse(
        { data: [{ name: 'reach', values: [{ value: 1 }] }] },
        DAY,
      ),
    ).toEqual([]);
  });

  it('total_value sem numero utilizavel nao vira zero', () => {
    expect(
      normalizePeriodResponse(
        { data: [{ name: 'likes', total_value: { value: 'muitos' } }] },
        DAY,
      ),
    ).toEqual([]);
  });
});

describe('normalizeMediaNode (formato 3: lifetime do post)', () => {
  const NODE: InstagramMediaNode = {
    id: '17895695668004550',
    timestamp: '2026-06-01T14:23:11+0000',
    media_type: 'IMAGE',
    media_product_type: 'FEED',
    insights: {
      data: [
        { name: 'reach', period: 'lifetime', values: [{ value: 980 }] },
        { name: 'likes', period: 'lifetime', values: [{ value: 64 }] },
      ],
    },
  };

  it('o ponto e ancorado no INSTANTE DA PUBLICACAO (snapshot lifetime)', () => {
    const points = normalizeMediaNode(NODE);

    expect(points).toHaveLength(2);
    expect(points[0].ts.toISOString()).toBe('2026-06-01T14:23:11.000Z');
    expect(points[0].value).toBe(980);
  });

  // 🔒 O ponto de idempotencia deste card: `media_type`/`media_product_type`
  // FORA das dimensoes. O Meta ja converteu IGTV em Reels, mudando o
  // product_type de midia existente — como dimensao entra no hash, isso teria
  // forkado a serie em duas.
  it('dimensoes carregam SO o media_id — nada de tipo de midia', () => {
    const [point] = normalizeMediaNode(NODE);

    expect(point.dimensions).toEqual({
      level: 'media',
      media_id: '17895695668004550',
    });
  });

  it('aceita lifetime em total_value tambem (a forma varia por metrica)', () => {
    const [point] = normalizeMediaNode({
      ...NODE,
      insights: { data: [{ name: 'saves', total_value: { value: 12 } }] },
    });

    expect(point.metric).toBe('saves');
    expect(point.value).toBe(12);
  });

  it('post sem id, sem timestamp ou sem insights e descartado', () => {
    expect(normalizeMediaNode({ ...NODE, id: undefined })).toEqual([]);
    expect(normalizeMediaNode({ ...NODE, timestamp: 'ontem' })).toEqual([]);
    expect(normalizeMediaNode({ ...NODE, insights: null })).toEqual([]);
  });
});

describe('mediaNodes', () => {
  it('extrai os nos da resposta e ignora lixo', () => {
    expect(mediaNodes({ data: [{ id: '1' }, { id: '2' }] })).toHaveLength(2);
    expect(mediaNodes({})).toEqual([]);
    expect(mediaNodes({ data: 'nao-e-array' })).toEqual([]);
    expect(mediaNodes({ data: [null, { id: '1' }] })).toHaveLength(1);
  });
});

describe('followersPoint', () => {
  it('le o total de seguidores do no do usuario', () => {
    expect(followersPoint({ followers_count: 5321 }, DAY)).toEqual({
      metric: 'followers',
      value: 5321,
      ts: DAY,
      dimensions: { level: 'account' },
    });
  });

  it('sem o campo, nao inventa ponto', () => {
    expect(followersPoint({}, DAY)).toBeNull();
    expect(followersPoint({ followers_count: 'muitos' }, DAY)).toBeNull();
  });
});
