import {
  buildConversionQuery,
  buildMetricsQuery,
  isGoogleAdsLevel,
  type DateRange,
} from './gaql';

const RANGE: DateRange = { since: '2026-05-01', until: '2026-05-02' };

describe('buildMetricsQuery', () => {
  it('cada nivel sai do recurso certo do Google', () => {
    expect(buildMetricsQuery('account', RANGE)).toContain('FROM customer');
    expect(buildMetricsQuery('campaign', RANGE)).toContain('FROM campaign');
    expect(buildMetricsQuery('ad_group', RANGE)).toContain('FROM ad_group');
  });

  it('seleciona o id proprio e os do pai — e mais nenhum', () => {
    expect(buildMetricsQuery('account', RANGE)).not.toContain('campaign.id');

    const campaign = buildMetricsQuery('campaign', RANGE);
    expect(campaign).toContain('campaign.id');
    expect(campaign).not.toContain('ad_group.id');

    const adGroup = buildMetricsQuery('ad_group', RANGE);
    expect(adGroup).toContain('campaign.id');
    expect(adGroup).toContain('ad_group.id');
  });

  // FIELD SELECTION + idempotencia: nome nao vira dimensao, entao nem se pede.
  it('NUNCA pede campo de nome', () => {
    for (const level of ['account', 'campaign', 'ad_group'] as const) {
      expect(buildMetricsQuery(level, RANGE)).not.toContain('.name');
    }
  });

  it('pede as escalares + as conversoes agregadas do proprio Google', () => {
    const query = buildMetricsQuery('campaign', RANGE);
    for (const field of [
      'metrics.cost_micros',
      'metrics.impressions',
      'metrics.clicks',
      'metrics.ctr',
      'metrics.average_cpc',
      'metrics.average_cpm',
      'metrics.conversions',
      'metrics.cost_per_conversion',
    ]) {
      expect(query).toContain(field);
    }
  });

  it('quebra por dia e filtra a janela com BETWEEN inclusivo', () => {
    const query = buildMetricsQuery('campaign', RANGE);
    expect(query).toContain('segments.date');
    expect(query).toContain(
      "WHERE segments.date BETWEEN '2026-05-01' AND '2026-05-02'",
    );
  });
});

describe('buildConversionQuery', () => {
  it('segmenta por categoria da acao de conversao', () => {
    expect(buildConversionQuery('campaign', RANGE)).toContain(
      'segments.conversion_action_category',
    );
  });

  // Com o segmento de acao de conversao, custo/impressao nao sao atribuiveis
  // por acao: pedi-los traria numero que nao significa o que parece.
  it('so pede metrica de CONVERSAO (nada de custo/impressao/clique)', () => {
    const query = buildConversionQuery('campaign', RANGE);
    expect(query).toContain('metrics.conversions');
    expect(query).not.toContain('metrics.cost_micros');
    expect(query).not.toContain('metrics.impressions');
    expect(query).not.toContain('metrics.clicks');
    expect(query).not.toContain('metrics.cost_per_conversion');
  });

  it('carrega os mesmos ids do nivel (a serie tem que casar com a principal)', () => {
    expect(buildConversionQuery('ad_group', RANGE)).toContain('ad_group.id');
  });
});

describe('isGoogleAdsLevel', () => {
  it('aceita so os niveis conhecidos', () => {
    expect(isGoogleAdsLevel('campaign')).toBe(true);
    expect(isGoogleAdsLevel('ad_group')).toBe(true);
    expect(isGoogleAdsLevel('account')).toBe(true);
    expect(isGoogleAdsLevel('adset')).toBe(false);
    expect(isGoogleAdsLevel('')).toBe(false);
  });
});
