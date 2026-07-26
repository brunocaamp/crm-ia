import {
  insightsRows,
  normalizeInsightsRow,
  type MetaInsightsRow,
} from './meta-insights.normalizer';

// ✅ Criterio de aceite "parsing/normalizacao" do card F2-T3. Modulo puro, logo
// tudo aqui roda sem rede, sem banco e sem credencial.

const ACTIONS = new Set(['lead', 'purchase']);
const DAY = new Date('2026-05-01T00:00:00.000Z');

// Linha tipica do Insights com level=campaign. Numeros vem como STRING.
const CAMPAIGN_ROW: MetaInsightsRow = {
  date_start: '2026-05-01',
  date_stop: '2026-05-01',
  campaign_id: '23851234567890123',
  spend: '349.02',
  impressions: '12034',
  clicks: '233',
  ctr: '1.936181',
  cpc: '1.498',
  cpm: '29.003',
  actions: [
    { action_type: 'link_click', value: '180' },
    { action_type: 'lead', value: '12' },
    { action_type: 'purchase', value: '3' },
  ],
  cost_per_action_type: [
    { action_type: 'lead', value: '29.085' },
    { action_type: 'purchase', value: '116.34' },
  ],
};

function byMetric(points: ReturnType<typeof normalizeInsightsRow>) {
  return new Map(
    points.map((point) => [
      `${point.metric}:${String(point.dimensions.action_type ?? '')}`,
      point,
    ]),
  );
}

describe('normalizeInsightsRow', () => {
  it('converte as escalares de string para numero', () => {
    const points = byMetric(
      normalizeInsightsRow(CAMPAIGN_ROW, 'campaign', ACTIONS),
    );

    expect(points.get('spend:')?.value).toBeCloseTo(349.02);
    expect(points.get('impressions:')?.value).toBe(12034);
    expect(points.get('clicks:')?.value).toBe(233);
    expect(points.get('ctr:')?.value).toBeCloseTo(1.936181);
    expect(points.get('cpc:')?.value).toBeCloseTo(1.498);
    expect(points.get('cpm:')?.value).toBeCloseTo(29.003);
  });

  it('date_start vira o instante do ponto (meia-noite UTC)', () => {
    const points = normalizeInsightsRow(CAMPAIGN_ROW, 'campaign', ACTIONS);
    expect(points.every((p) => p.ts.getTime() === DAY.getTime())).toBe(true);
  });

  // A convencao do card: conversoes e CPL/CPA saem por action_type, sem
  // agregado inventado por nos.
  it('CONVERSOES e CPL/CPA saem por action_type', () => {
    const points = byMetric(
      normalizeInsightsRow(CAMPAIGN_ROW, 'campaign', ACTIONS),
    );

    expect(points.get('actions:lead')?.value).toBe(12);
    expect(points.get('actions:purchase')?.value).toBe(3);
    // CPL = cost_per_action{lead}: numero do proprio Meta, nao derivado.
    expect(points.get('cost_per_action:lead')?.value).toBeCloseTo(29.085);
    expect(points.get('cost_per_action:purchase')?.value).toBeCloseTo(116.34);
  });

  it('NAO existe metrica agregada `conversions` (o Meta ja usa esse nome)', () => {
    const metrics = normalizeInsightsRow(CAMPAIGN_ROW, 'campaign', ACTIONS).map(
      (p) => p.metric,
    );
    expect(metrics).not.toContain('conversions');
    expect(metrics).not.toContain('cost_per_conversion');
  });

  it('a allowlist filtra: link_click nao vira ponto', () => {
    const points = normalizeInsightsRow(CAMPAIGN_ROW, 'campaign', ACTIONS);
    expect(points.some((p) => p.dimensions.action_type === 'link_click')).toBe(
      false,
    );
  });

  it('campo ausente e OMITIDO, nunca convertido em zero', () => {
    // O Meta omite cpc/cpm quando nao houve clique. Gravar 0 diria "custo por
    // clique foi zero", que e uma afirmacao diferente de "nao houve clique".
    const semCliques: MetaInsightsRow = {
      date_start: '2026-05-01',
      campaign_id: '1',
      spend: '10.00',
      impressions: '500',
      clicks: '0',
    };
    const metrics = normalizeInsightsRow(semCliques, 'campaign', ACTIONS).map(
      (p) => p.metric,
    );

    expect(metrics).toContain('clicks');
    expect(metrics).not.toContain('cpc');
    expect(metrics).not.toContain('cpm');
    expect(metrics).not.toContain('ctr');
  });

  it('valor nao-numerico e descartado (nao vira NaN na hypertable)', () => {
    const podre: MetaInsightsRow = {
      date_start: '2026-05-01',
      campaign_id: '1',
      spend: 'nao-e-numero',
      impressions: '10',
    };
    const metrics = normalizeInsightsRow(podre, 'campaign', ACTIONS).map(
      (p) => p.metric,
    );

    expect(metrics).toEqual(['impressions']);
  });

  // 🔒 O ponto de idempotencia: so ID vira dimensao.
  it('dimensoes carregam SO ids — nenhum nome de campanha', () => {
    const comNome: MetaInsightsRow = {
      ...CAMPAIGN_ROW,
      campaign_name: 'Black Friday 2026',
    };
    const [point] = normalizeInsightsRow(comNome, 'campaign', ACTIONS);

    expect(point.dimensions).toEqual({
      level: 'campaign',
      campaign_id: '23851234567890123',
    });
    expect(Object.keys(point.dimensions)).not.toContain('campaign_name');
  });

  it('cada nivel carrega os ids do pai (ad traz campanha e adset)', () => {
    const adRow: MetaInsightsRow = {
      date_start: '2026-05-01',
      campaign_id: 'c1',
      adset_id: 'a1',
      ad_id: 'x1',
      impressions: '5',
    };
    const [point] = normalizeInsightsRow(adRow, 'ad', ACTIONS);

    expect(point.dimensions).toEqual({
      level: 'ad',
      campaign_id: 'c1',
      adset_id: 'a1',
      ad_id: 'x1',
    });
  });

  it('nivel account nao inventa id de entidade', () => {
    const accountRow: MetaInsightsRow = {
      date_start: '2026-05-01',
      spend: '1000',
    };
    const [point] = normalizeInsightsRow(accountRow, 'account', ACTIONS);

    expect(point.dimensions).toEqual({ level: 'account' });
  });

  // Sem este corte, duas campanhas cairiam na mesma chave de idempotencia
  // ({level:campaign}) e uma sobrescreveria a outra pelo ON CONFLICT.
  it('linha SEM o id do proprio nivel e descartada (senao colidiria a serie)', () => {
    const semId: MetaInsightsRow = {
      date_start: '2026-05-01',
      spend: '10',
    };
    expect(normalizeInsightsRow(semId, 'campaign', ACTIONS)).toEqual([]);
  });

  it('linha sem date_start utilizavel e descartada', () => {
    for (const date_start of [undefined, '', 'ontem', '2026-05', 42]) {
      expect(
        normalizeInsightsRow(
          { date_start, campaign_id: '1', spend: '10' },
          'campaign',
          ACTIONS,
        ),
      ).toEqual([]);
    }
  });

  it('actions em formato inesperado nao derruba a linha', () => {
    const estranho: MetaInsightsRow = {
      ...CAMPAIGN_ROW,
      actions: 'isto deveria ser um array',
      cost_per_action_type: null,
    };
    const metrics = normalizeInsightsRow(estranho, 'campaign', ACTIONS).map(
      (p) => p.metric,
    );

    expect(metrics).toContain('spend');
    expect(metrics).not.toContain('actions');
  });
});

describe('insightsRows', () => {
  it('extrai as linhas da resposta', () => {
    expect(insightsRows({ data: [{ a: 1 }, { b: 2 }] })).toHaveLength(2);
  });

  it('resposta sem `data` utilizavel vira pagina vazia (nao explode)', () => {
    expect(insightsRows({})).toEqual([]);
    expect(insightsRows({ data: 'nao-e-array' })).toEqual([]);
    expect(insightsRows({ data: [null, { a: 1 }] })).toHaveLength(1);
  });
});
