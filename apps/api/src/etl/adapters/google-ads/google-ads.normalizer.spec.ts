import {
  nextPageToken,
  normalizeConversionRow,
  normalizeMetricsRow,
  searchRows,
  type GoogleAdsRow,
} from './google-ads.normalizer';

// ✅ Criterio de aceite "normalizacao" do card F2-T4, com o adendo do card:
// "consistente com F2-T3 (mesmas colunas semanticas)". Modulo puro, logo tudo
// aqui roda sem rede, sem banco e sem credencial.

const DAY = new Date('2026-05-01T00:00:00.000Z');

// Linha tipica de `FROM campaign`. Repare: int64 vem como STRING, double vem
// como numero, e dinheiro vem em MICROS.
const CAMPAIGN_ROW: GoogleAdsRow = {
  campaign: { id: '17654321098' },
  metrics: {
    costMicros: '349020000',
    impressions: '12034',
    clicks: '233',
    ctr: 0.01936181,
    averageCpc: 1498000,
    averageCpm: 29003000,
    conversions: 12,
    costPerConversion: 29085000,
  },
  segments: { date: '2026-05-01' },
};

function byMetric(points: ReturnType<typeof normalizeMetricsRow>) {
  return new Map(
    points.map((point) => [
      `${point.metric}:${String(point.dimensions.action_type ?? '')}`,
      point,
    ]),
  );
}

describe('normalizeMetricsRow', () => {
  // O coracao do card: as mesmas colunas do Meta, nas mesmas unidades.
  it('MICROS viram moeda da conta (spend, cpc, cpm, CPA)', () => {
    const points = byMetric(normalizeMetricsRow(CAMPAIGN_ROW, 'campaign'));

    expect(points.get('spend:')?.value).toBeCloseTo(349.02);
    expect(points.get('cpc:')?.value).toBeCloseTo(1.498);
    expect(points.get('cpm:')?.value).toBeCloseTo(29.003);
    expect(points.get('cost_per_action:all')?.value).toBeCloseTo(29.085);
  });

  // Sem isto, `ctr` do Google (0.019) e do Meta (1.93) conviveriam na mesma
  // coluna em escalas diferentes e qualquer comparacao estaria errada.
  it('CTR vem em FRACAO e e gravado em PERCENTUAL (como o Meta)', () => {
    const points = byMetric(normalizeMetricsRow(CAMPAIGN_ROW, 'campaign'));
    expect(points.get('ctr:')?.value).toBeCloseTo(1.936181);
  });

  it('int64 serializado como string vira numero', () => {
    const points = byMetric(normalizeMetricsRow(CAMPAIGN_ROW, 'campaign'));
    expect(points.get('impressions:')?.value).toBe(12034);
    expect(points.get('clicks:')?.value).toBe(233);
  });

  it('segments.date vira o instante do ponto (meia-noite UTC)', () => {
    const points = normalizeMetricsRow(CAMPAIGN_ROW, 'campaign');
    expect(points.every((p) => p.ts.getTime() === DAY.getTime())).toBe(true);
  });

  // A convencao da F2-T3 mantida: conversao SEMPRE sai com action_type. O
  // agregado do Google ganha o tipo explicito `all` em vez de virar uma metrica
  // `conversions` paralela.
  it('as conversoes agregadas saem como actions/cost_per_action{all}', () => {
    const points = byMetric(normalizeMetricsRow(CAMPAIGN_ROW, 'campaign'));

    expect(points.get('actions:all')?.value).toBe(12);
    expect(points.get('cost_per_action:all')?.value).toBeCloseTo(29.085);
    expect(points.get('actions:all')?.dimensions).toEqual({
      level: 'campaign',
      campaign_id: '17654321098',
      action_type: 'all',
    });
  });

  it('NAO existe metrica `conversions` nossa (mesma regra da F2-T3)', () => {
    const metrics = normalizeMetricsRow(CAMPAIGN_ROW, 'campaign').map(
      (p) => p.metric,
    );
    expect(metrics).not.toContain('conversions');
    expect(metrics).not.toContain('cost_per_conversion');
  });

  it('campo ausente e OMITIDO, nunca convertido em zero', () => {
    // Sem clique, o Google nao devolve cpc/ctr. Gravar 0 diria "custo por
    // clique foi zero", que e outra afirmacao.
    const semCliques: GoogleAdsRow = {
      campaign: { id: '1' },
      metrics: { costMicros: '10000000', impressions: '500', clicks: '0' },
      segments: { date: '2026-05-01' },
    };
    const metrics = normalizeMetricsRow(semCliques, 'campaign').map(
      (p) => p.metric,
    );

    expect(metrics).toContain('clicks');
    expect(metrics).not.toContain('cpc');
    expect(metrics).not.toContain('cpm');
    expect(metrics).not.toContain('ctr');
    expect(metrics).not.toContain('actions');
  });

  it('valor nao-numerico e descartado (nao vira NaN na hypertable)', () => {
    const podre: GoogleAdsRow = {
      campaign: { id: '1' },
      metrics: { costMicros: 'nao-e-numero', impressions: '10' },
      segments: { date: '2026-05-01' },
    };
    const metrics = normalizeMetricsRow(podre, 'campaign').map((p) => p.metric);

    expect(metrics).toEqual(['impressions']);
  });

  // 🔒 O ponto de idempotencia: so ID vira dimensao.
  it('dimensoes carregam SO ids — nenhum nome de campanha', () => {
    const comNome: GoogleAdsRow = {
      ...CAMPAIGN_ROW,
      campaign: { id: '17654321098', name: 'Black Friday 2026' },
    };
    const [point] = normalizeMetricsRow(comNome, 'campaign');

    expect(point.dimensions).toEqual({
      level: 'campaign',
      campaign_id: '17654321098',
    });
  });

  it('cada nivel carrega os ids do pai (ad_group traz a campanha)', () => {
    const adGroupRow: GoogleAdsRow = {
      campaign: { id: 'c1' },
      adGroup: { id: 'g1' },
      metrics: { impressions: '5' },
      segments: { date: '2026-05-01' },
    };
    const [point] = normalizeMetricsRow(adGroupRow, 'ad_group');

    expect(point.dimensions).toEqual({
      level: 'ad_group',
      campaign_id: 'c1',
      ad_group_id: 'g1',
    });
  });

  it('nivel account nao inventa id de entidade', () => {
    const accountRow: GoogleAdsRow = {
      metrics: { costMicros: '1000000000' },
      segments: { date: '2026-05-01' },
    };
    const [point] = normalizeMetricsRow(accountRow, 'account');

    expect(point.dimensions).toEqual({ level: 'account' });
    expect(point.value).toBeCloseTo(1000);
  });

  // Sem este corte, duas campanhas cairiam na mesma chave de idempotencia
  // ({level:campaign}) e uma sobrescreveria a outra pelo ON CONFLICT.
  it('linha SEM o id do proprio nivel e descartada (senao colidiria a serie)', () => {
    const semId: GoogleAdsRow = {
      metrics: { costMicros: '10000000' },
      segments: { date: '2026-05-01' },
    };
    expect(normalizeMetricsRow(semId, 'campaign')).toEqual([]);
    expect(
      normalizeMetricsRow({ ...semId, campaign: null }, 'campaign'),
    ).toEqual([]);
  });

  it('linha sem segments.date utilizavel e descartada', () => {
    for (const date of [undefined, '', 'ontem', '2026-05', 42]) {
      expect(
        normalizeMetricsRow(
          {
            campaign: { id: '1' },
            metrics: { clicks: '1' },
            segments: { date },
          },
          'campaign',
        ),
      ).toEqual([]);
    }
    expect(
      normalizeMetricsRow({ campaign: { id: '1' }, metrics: {} }, 'campaign'),
    ).toEqual([]);
  });

  it('metrics em formato inesperado nao derruba a linha', () => {
    expect(
      normalizeMetricsRow(
        {
          campaign: { id: '1' },
          metrics: null,
          segments: { date: '2026-05-01' },
        },
        'campaign',
      ),
    ).toEqual([]);
  });
});

describe('normalizeConversionRow', () => {
  const ROW: GoogleAdsRow = {
    campaign: { id: 'c1' },
    metrics: { conversions: 7.5 },
    segments: { date: '2026-05-01', conversionActionCategory: 'LEAD' },
  };

  it('a categoria do Google vira o action_type (mesmo eixo do Meta)', () => {
    const [point] = normalizeConversionRow(ROW, 'campaign');

    expect(point.metric).toBe('actions');
    expect(point.value).toBe(7.5);
    expect(point.dimensions).toEqual({
      level: 'campaign',
      campaign_id: 'c1',
      action_type: 'lead',
    });
  });

  // O Google nao atribui custo por acao de conversao; derivar CPA por categoria
  // seria numero NOSSO — o que a F2-T3 proibiu.
  it('nunca emite cost_per_action por categoria', () => {
    const metrics = normalizeConversionRow(
      { ...ROW, metrics: { conversions: 1, costPerConversion: 5000000 } },
      'campaign',
    ).map((p) => p.metric);

    expect(metrics).toEqual(['actions']);
  });

  it('categoria sem significado (UNSPECIFIED/UNKNOWN) nao vira ponto', () => {
    for (const conversionActionCategory of [
      'UNSPECIFIED',
      'UNKNOWN',
      undefined,
      '',
      null,
    ]) {
      expect(
        normalizeConversionRow(
          {
            ...ROW,
            segments: { date: '2026-05-01', conversionActionCategory },
          },
          'campaign',
        ),
      ).toEqual([]);
    }
  });

  it('sem valor de conversao nao emite ponto (nao inventa zero)', () => {
    expect(normalizeConversionRow({ ...ROW, metrics: {} }, 'campaign')).toEqual(
      [],
    );
  });
});

describe('searchRows / nextPageToken', () => {
  it('extrai as linhas da resposta', () => {
    expect(searchRows({ results: [{ a: 1 }, { b: 2 }] })).toHaveLength(2);
  });

  it('resposta sem `results` utilizavel vira pagina vazia (nao explode)', () => {
    expect(searchRows({})).toEqual([]);
    expect(searchRows({ results: 'nao-e-array' })).toEqual([]);
    expect(searchRows({ results: [null, { a: 1 }] })).toHaveLength(1);
  });

  it('cursor: string vazia ou ausente conta como fim', () => {
    expect(nextPageToken({ nextPageToken: 'abc' })).toBe('abc');
    expect(nextPageToken({ nextPageToken: '' })).toBeUndefined();
    expect(nextPageToken({})).toBeUndefined();
    expect(nextPageToken({ nextPageToken: 42 })).toBeUndefined();
  });
});
