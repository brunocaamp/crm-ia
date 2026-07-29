import { describe, expect, it } from 'vitest';

import {
  CHANNELS,
  DASHBOARD_MAX_PANELS,
  accountsForChannel,
  buildDashboardPanels,
  kpiPanelId,
  resolvePeriod,
  seriesPanelId,
  visibleChannels,
  type DashboardFilters,
} from './dashboard-panels';

const NOW = new Date('2026-06-15T13:45:00.000Z');

function filters(overrides: Partial<DashboardFilters> = {}): DashboardFilters {
  return {
    projectId: '11111111-1111-4111-8111-111111111111',
    period: '28d',
    channel: 'all',
    accountId: null,
    compare: true,
    ...overrides,
  };
}

describe('resolvePeriod', () => {
  it('fecha a janela em meia-noite UTC e deixa o dia em curso de fora', () => {
    // `to` = inicio de HOJE (janela semi-aberta): o dia corrente ainda esta
    // incompleto na plataforma de origem, igual ao computeWindow do ETL.
    expect(resolvePeriod('7d', NOW)).toEqual({
      from: '2026-06-08T00:00:00.000Z',
      to: '2026-06-15T00:00:00.000Z',
    });
  });

  it('cobre os tres presets, sempre com to > from', () => {
    for (const period of ['7d', '28d', '90d'] as const) {
      const { from, to } = resolvePeriod(period, NOW);
      expect(new Date(to).getTime()).toBeGreaterThan(new Date(from).getTime());
      expect(from).toMatch(/T00:00:00\.000Z$/);
      expect(to).toMatch(/T00:00:00\.000Z$/);
    }
  });
});

describe('buildDashboardPanels', () => {
  it('🔴 fixa `source` E `filters.level` em TODO painel', () => {
    // A regra que a tela nao pode quebrar: os quatro adapters usam vocabularios
    // de `level` diferentes e os nomes de metrica se repetem entre pago e
    // organico. Um painel sem `source` somaria clique pago com clique de busca.
    const panels = buildDashboardPanels(filters(), NOW);

    expect(panels.length).toBeGreaterThan(0);
    for (const panel of panels) {
      expect(panel.source).toBeTruthy();
      expect(panel.filters.level).toBeTruthy();
      const channel = CHANNELS.find((item) => item.id === panel.source);
      expect(panel.filters.level).toBe(channel?.level);
    }
  });

  it('cabe no teto de paineis da F2-T8 com todos os canais visiveis', () => {
    // Se a composicao crescer alem do teto, isto quebra AQUI — nao com um 400
    // em producao.
    expect(buildDashboardPanels(filters(), NOW).length).toBeLessThanOrEqual(DASHBOARD_MAX_PANELS);
  });

  it('gera KPIs + uma serie por canal, com ids unicos', () => {
    const panels = buildDashboardPanels(filters(), NOW);
    const expected = CHANNELS.reduce((total, channel) => total + channel.kpis.length + 1, 0);

    expect(panels).toHaveLength(expected);
    expect(new Set(panels.map((panel) => panel.id)).size).toBe(panels.length);
    for (const channel of CHANNELS) {
      expect(panels.some((panel) => panel.id === seriesPanelId(channel.id))).toBe(true);
      for (const metric of channel.kpis) {
        expect(panels.some((panel) => panel.id === kpiPanelId(channel.id, metric))).toBe(true);
      }
    }
  });

  it('o filtro de canal reduz o lote aquele canal', () => {
    const panels = buildDashboardPanels(filters({ channel: 'gsc' }), NOW);

    expect(panels.every((panel) => panel.source === 'gsc')).toBe(true);
    expect(panels.every((panel) => panel.filters.level === 'site')).toBe(true);
  });

  it('propaga accountId para todos os paineis do canal escolhido', () => {
    const panels = buildDashboardPanels(
      filters({ channel: 'meta_ads', accountId: 'act_123' }),
      NOW,
    );

    expect(panels.every((panel) => panel.accountId === 'act_123')).toBe(true);
  });

  it('ignora accountId quando o filtro esta em "todos os canais"', () => {
    // Aplicar um act_ do Meta aos paineis do GSC nao daria erro, daria VAZIO —
    // o pior resultado possivel, porque parece dado.
    const panels = buildDashboardPanels(filters({ channel: 'all', accountId: 'act_123' }), NOW);

    expect(panels.every((panel) => panel.accountId === undefined)).toBe(true);
  });

  it('o toggle de comparacao troca o shape dos KPIs entre compare e value', () => {
    const withCompare = buildDashboardPanels(filters({ compare: true }), NOW);
    const withoutCompare = buildDashboardPanels(filters({ compare: false }), NOW);

    const kpiShapes = (panels: typeof withCompare) =>
      new Set(panels.filter((panel) => panel.shape !== 'timeseries').map((panel) => panel.shape));

    expect(kpiShapes(withCompare)).toEqual(new Set(['compare']));
    expect(kpiShapes(withoutCompare)).toEqual(new Set(['value']));
    // A serie nao muda de forma, e o numero de paineis tambem nao.
    expect(withoutCompare).toHaveLength(withCompare.length);
  });

  it('nunca envia `previous` — o periodo anterior e derivado pela API', () => {
    const panels = buildDashboardPanels(filters({ compare: true }), NOW);
    for (const panel of panels) {
      expect(panel).not.toHaveProperty('previous');
    }
  });

  it('carimba o projeto em todo painel (escopo fail-closed da F2-T7)', () => {
    const panels = buildDashboardPanels(filters({ projectId: 'proj-x' }), NOW);
    expect(panels.every((panel) => panel.projectId === 'proj-x')).toBe(true);
  });
});

describe('visibleChannels', () => {
  it('devolve todos com "all" e so um com um id', () => {
    expect(visibleChannels('all')).toHaveLength(CHANNELS.length);
    expect(visibleChannels('instagram_insights').map((channel) => channel.id)).toEqual([
      'instagram_insights',
    ]);
  });
});

describe('accountsForChannel', () => {
  const sources = [
    { source: 'meta_ads', accountId: 'act_2' },
    { source: 'meta_ads', accountId: 'act_1' },
    { source: 'meta_ads', accountId: 'act_1' },
    { source: 'gsc', accountId: 'sc-domain:exemplo.com' },
  ];

  it('filtra pelo canal, deduplica e ordena', () => {
    expect(accountsForChannel(sources, 'meta_ads')).toEqual(['act_1', 'act_2']);
  });

  it('nao lista conta quando o filtro esta em "todos os canais"', () => {
    // Conta e sempre DENTRO de um canal: metric_points e chaveada por
    // (source, account_id) e o mesmo id pode existir em fontes diferentes.
    expect(accountsForChannel(sources, 'all')).toEqual([]);
  });
});
