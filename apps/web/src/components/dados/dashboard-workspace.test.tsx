import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { axe } from 'vitest-axe';

import { CHANNELS, kpiPanelId, seriesPanelId } from '@/lib/dashboard-panels';
import type { MetricUnit, PanelResult, ResolvedMetric } from '@/lib/dashboard-types';
import { DashboardWorkspace } from './dashboard-workspace';

// --- Server actions mockadas (o BFF nao roda no jsdom) --------------------
const runDashboardAction = vi.fn();
const listProjectSourcesAction = vi.fn();

vi.mock('@/lib/dashboard-actions', () => ({
  runDashboardAction: (...a: unknown[]) => runDashboardAction(...a),
  listProjectSourcesAction: (...a: unknown[]) => listProjectSourcesAction(...a),
}));

const UNITS: Record<string, MetricUnit> = {
  spend: 'currency',
  clicks: 'count',
  impressions: 'count',
  ctr: 'percent',
  cpc: 'currency',
  reach: 'count',
  followers: 'count',
  total_interactions: 'count',
  position: 'rank',
};

const LABELS: Record<string, string> = {
  spend: 'Investimento',
  clicks: 'Cliques',
  impressions: 'Impressoes',
  ctr: 'CTR',
  cpc: 'CPC',
  reach: 'Alcance',
  followers: 'Seguidores',
  total_interactions: 'Interacoes',
  position: 'Posicao media',
};

function metric(id: string, warnings: string[] = []): ResolvedMetric {
  return {
    id,
    kind: 'measure',
    label: LABELS[id] ?? id,
    description: '',
    unit: UNITS[id] ?? 'count',
    formula: `soma(${id})`,
    filterDimensions: ['level'],
    breakdownDimensions: ['level'],
    requiresDimension: ['level'],
    sources: ['meta_ads'],
    available: true,
    additive: true,
    components: [id],
    note: warnings[0],
  };
}

const CATALOG: ResolvedMetric[] = Object.keys(UNITS).map((id) => metric(id));

const PROJECTS = [
  { id: 'p1', name: 'Projeto 1', folderId: null },
  { id: 'p2', name: 'Projeto 2', folderId: null },
];

const ALL_SOURCES = CHANNELS.map((channel) => ({
  source: channel.id,
  accountId: `${channel.id}-conta-1`,
}));

function compareResult(id: string, metricId: string, value: number, deltaPercent: number | null) {
  return {
    id,
    ok: true,
    data: {
      metric: metric(metricId),
      warnings: [] as string[],
      current: { from: '', to: '', value, components: {}, sources: [] },
      previous: { from: '', to: '', value: 1, components: {}, sources: [] },
      delta: 1,
      deltaPercent,
    },
  };
}

function valueResult(id: string, metricId: string, value: number) {
  return {
    id,
    ok: true,
    data: {
      metric: metric(metricId),
      warnings: [] as string[],
      from: '',
      to: '',
      value,
      components: {},
      sources: [],
    },
  };
}

function seriesResult(id: string, metricId: string, warnings: string[] = []) {
  return {
    id,
    ok: true,
    data: {
      metric: metric(metricId),
      warnings,
      bucket: 'day',
      from: '',
      to: '',
      points: [
        { ts: '2026-06-01T00:00:00.000Z', value: 10, components: {}, sources: [] },
        { ts: '2026-06-02T00:00:00.000Z', value: 20, components: {}, sources: [] },
      ],
      total: { value: 30, components: {}, sources: [] },
    },
  };
}

/** Lote completo (todos os canais), no shape que o filtro `compare` produz. */
function buildResults(options: { compare?: boolean; warnings?: string[] } = {}): PanelResult[] {
  const { compare = true, warnings = [] } = options;
  const results: PanelResult[] = [];
  CHANNELS.forEach((channel, channelIndex) => {
    channel.kpis.forEach((metricId, metricIndex) => {
      const id = kpiPanelId(channel.id, metricId);
      const value = (channelIndex + 1) * 1000 + metricIndex;
      results.push(
        compare ? compareResult(id, metricId, value, 8.2) : valueResult(id, metricId, value),
      );
    });
    results.push(seriesResult(seriesPanelId(channel.id), channel.series, warnings));
  });
  return results;
}

function renderWorkspace() {
  return render(<DashboardWorkspace projects={PROJECTS} catalog={CATALOG} initialProjectId="p1" />);
}

/** A secao de um canal, achada pelo <h3> que a rotula. */
function sectionOf(channelLabel: string): HTMLElement {
  return screen.getByRole('region', { name: channelLabel });
}

/**
 * Rotulo de um KPI card. Precisa ser especifico: o mesmo texto aparece de novo
 * como cabecalho da tabela `sr-only` do grafico (que e proposital — quem usa
 * leitor de tela precisa da coluna nomeada).
 */
function kpiLabels(section: HTMLElement): string[] {
  return [...section.querySelectorAll('[data-slot="card-header"] > span')].map(
    (node) => node.textContent ?? '',
  );
}

describe('DashboardWorkspace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listProjectSourcesAction.mockResolvedValue(ALL_SOURCES);
    runDashboardAction.mockResolvedValue({ results: buildResults(), error: null });
  });

  it('renderiza KPIs de trafego pago e organico na mesma tela', async () => {
    renderWorkspace();

    const meta = sectionOf('Meta Ads');
    // 1000 -> "1.000,00" (currency, sem simbolo de moeda: nao gravamos a moeda).
    expect(await within(meta).findByText('1.000,00')).toBeInTheDocument();
    expect(kpiLabels(meta)).toEqual(['Investimento', 'Cliques', 'CTR', 'CPC']);

    const gsc = sectionOf('Search Console');
    expect(kpiLabels(gsc)).toContain('Posicao media');

    expect(screen.getByText('Trafego pago')).toBeInTheDocument();
    expect(screen.getByText('Trafego organico')).toBeInTheDocument();
  });

  it('mostra skeleton (aria-busy) enquanto o lote nao volta', async () => {
    let resolveRun: (value: { results: PanelResult[]; error: null }) => void = () => {};
    runDashboardAction.mockReturnValue(
      new Promise((resolve) => {
        resolveRun = resolve;
      }),
    );

    const { container } = renderWorkspace();

    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Carregando metricas.');
    // Regressao: "sem vinculo" nao pode piscar enquanto os vinculos carregam —
    // lista vazia por ainda-nao-carregou nao e a mesma coisa que sem vinculo.
    expect(screen.queryByText('Canal sem conta vinculada')).not.toBeInTheDocument();
    expect(screen.queryByText('Projeto sem fontes de dados vinculadas')).not.toBeInTheDocument();

    resolveRun({ results: buildResults(), error: null });
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('Metricas atualizadas.'),
    );
  });

  it('isola erro de UM painel sem derrubar os vizinhos', async () => {
    const results = buildResults();
    const broken = results.find((result) => result.id === kpiPanelId('meta_ads', 'clicks'));
    Object.assign(broken as PanelResult, {
      ok: false,
      data: undefined,
      error: 'metrica desconhecida: clicks',
    });
    runDashboardAction.mockResolvedValue({ results, error: null });

    renderWorkspace();

    const meta = sectionOf('Meta Ads');
    expect(await within(meta).findByText('metrica desconhecida: clicks')).toBeInTheDocument();
    // O vizinho continua mostrando numero.
    expect(within(meta).getByText('1.000,00')).toBeInTheDocument();
  });

  it('falha do lote inteiro mostra alerta e o botao refaz a chamada', async () => {
    runDashboardAction.mockResolvedValueOnce({
      results: [],
      error: 'Nao foi possivel carregar os dados do dashboard.',
    });

    renderWorkspace();

    const alert = await screen.findByText('Nao foi possivel carregar os dados do dashboard.');
    expect(alert).toBeInTheDocument();

    runDashboardAction.mockResolvedValue({ results: buildResults(), error: null });
    fireEvent.click(screen.getByRole('button', { name: /tentar novamente/i }));

    await waitFor(() => expect(runDashboardAction).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        screen.queryByText('Nao foi possivel carregar os dados do dashboard.'),
      ).not.toBeInTheDocument(),
    );
  });

  it('projeto sem fontes vinculadas explica o vazio em vez de zerar os cards', async () => {
    // Fail-closed da F2-T7: sem vinculo o resultado e VAZIO, nunca os dados do
    // tenant inteiro — a tela precisa dizer isso.
    listProjectSourcesAction.mockResolvedValue([]);
    runDashboardAction.mockResolvedValue({ results: [], error: null });

    renderWorkspace();

    expect(await screen.findByText('Projeto sem fontes de dados vinculadas')).toBeInTheDocument();
  });

  it('canal sem conta vinculada e diferente de canal sem dados', async () => {
    listProjectSourcesAction.mockResolvedValue([{ source: 'meta_ads', accountId: 'act_1' }]);

    renderWorkspace();

    const gsc = await screen.findByRole('region', { name: 'Search Console' });
    await waitFor(() =>
      expect(within(gsc).getByText('Canal sem conta vinculada')).toBeInTheDocument(),
    );
    // O canal vinculado continua mostrando os cards.
    expect(kpiLabels(sectionOf('Meta Ads'))).toContain('Investimento');
  });

  it('filtro de canal reflete na tela e no pedido', async () => {
    renderWorkspace();
    await screen.findByRole('region', { name: 'Meta Ads' });

    fireEvent.change(screen.getByLabelText('Canal'), { target: { value: 'gsc' } });

    await waitFor(() =>
      expect(runDashboardAction).toHaveBeenLastCalledWith(
        expect.objectContaining({ channel: 'gsc' }),
      ),
    );
    expect(screen.queryByRole('region', { name: 'Meta Ads' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Search Console' })).toBeInTheDocument();
  });

  it('filtro de conta so lista contas do canal escolhido e vai no pedido', async () => {
    renderWorkspace();
    await screen.findByRole('region', { name: 'Meta Ads' });

    // Com "todos os canais" nao ha resposta unica: o seletor fica desabilitado.
    expect(screen.getByLabelText('Conta')).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Canal'), { target: { value: 'meta_ads' } });
    await waitFor(() => expect(screen.getByLabelText('Conta')).toBeEnabled());

    fireEvent.change(screen.getByLabelText('Conta'), {
      target: { value: 'meta_ads-conta-1' },
    });

    await waitFor(() =>
      expect(runDashboardAction).toHaveBeenLastCalledWith(
        expect.objectContaining({ channel: 'meta_ads', accountId: 'meta_ads-conta-1' }),
      ),
    );
  });

  it('trocar de projeto recarrega vinculos e zera a conta escolhida', async () => {
    renderWorkspace();
    await screen.findByRole('region', { name: 'Meta Ads' });

    fireEvent.change(screen.getByLabelText('Projeto'), { target: { value: 'p2' } });

    await waitFor(() => expect(listProjectSourcesAction).toHaveBeenLastCalledWith('p2'));
    expect(runDashboardAction).toHaveBeenLastCalledWith(
      expect.objectContaining({ projectId: 'p2', accountId: null }),
    );
  });

  it('desligar a comparacao troca o shape e some com os deltas', async () => {
    renderWorkspace();
    const meta = await screen.findByRole('region', { name: 'Meta Ads' });
    expect(within(meta).getAllByText('+8,20%').length).toBeGreaterThan(0);

    runDashboardAction.mockResolvedValue({
      results: buildResults({ compare: false }),
      error: null,
    });
    fireEvent.click(screen.getByLabelText('Comparar com o periodo anterior'));

    await waitFor(() =>
      expect(runDashboardAction).toHaveBeenLastCalledWith(
        expect.objectContaining({ compare: false }),
      ),
    );
    await waitFor(() => expect(screen.queryByText('+8,20%')).not.toBeInTheDocument());
    // O numero continua na tela — some so a variacao.
    expect(within(sectionOf('Meta Ads')).getByText('1.000,00')).toBeInTheDocument();
  });

  it('avisos da API aparecem agregados, sem repeticao', async () => {
    runDashboardAction.mockResolvedValue({
      results: buildResults({
        warnings: ['Somado sem conversao de moeda — contas em moedas diferentes.'],
      }),
      error: null,
    });

    renderWorkspace();

    const warnings = await screen.findAllByText(
      'Somado sem conversao de moeda — contas em moedas diferentes.',
    );
    // Um por secao (o aviso veio no painel de serie de cada canal), nunca um por card.
    expect(warnings).toHaveLength(CHANNELS.length);
  });

  it('nao tem violacoes de acessibilidade', async () => {
    const { container } = renderWorkspace();
    await screen.findByRole('region', { name: 'Meta Ads' });

    expect(await axe(container)).toHaveNoViolations();
  });
});
