'use client';

import * as React from 'react';

import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import type { Project } from '@/lib/chat-types';
import { listProjectSourcesAction, runDashboardAction } from '@/lib/dashboard-actions';
import {
  CHANNEL_GROUPS,
  visibleChannels,
  type ChannelGroup,
  type DashboardFilters,
} from '@/lib/dashboard-panels';
import type { MetricSourcePair, PanelResult, ResolvedMetric } from '@/lib/dashboard-types';
import { ChannelSection } from './channel-section';
import { DashboardFiltersBar } from './dashboard-filters';

interface DashboardWorkspaceProps {
  projects: Project[];
  catalog: ResolvedMetric[];
  initialProjectId: string;
}

// Referencias estaveis: entram em dependencia de useMemo, entao recriar a cada
// render invalidaria o memo sem motivo.
const NO_SOURCES: MetricSourcePair[] = [];
const EMPTY_RESULTS: Map<string, PanelResult> = new Map();

const DEFAULT_FILTERS = {
  period: '28d',
  channel: 'all',
  accountId: null,
  compare: true,
} satisfies Omit<DashboardFilters, 'projectId'>;

/**
 * Orquestrador do modulo de dashboards (F2-T9). Client component: mantem os
 * filtros e o resultado do lote. Todo acesso a dado passa por Server Action —
 * o browser nunca fala direto com o apps/api (F0-T8).
 *
 * O primeiro lote roda AQUI (efeito no mount), nao no Server Component: assim o
 * skeleton e o caminho real de carregamento, e nao um caso especial do primeiro
 * paint que ninguem testa. Custo aceito: um flash de skeleton na entrada.
 */
export function DashboardWorkspace({
  projects,
  catalog,
  initialProjectId,
}: DashboardWorkspaceProps) {
  const [filters, setFilters] = React.useState<DashboardFilters>({
    projectId: initialProjectId,
    ...DEFAULT_FILTERS,
  });
  // 🔴 O que esta carregado vem SEMPRE junto do pedido que o produziu. Assim
  // `loading` e DERIVADO ("o que tenho na mao nao e o que estou pedindo") em vez
  // de ser um flag ligado antes de cada await — o que evita o estado impossivel
  // "loading=false com dado do filtro anterior na tela". Pelo mesmo motivo, a
  // lista de fontes carrega o projeto: lista vazia por "ainda nao carregou" e
  // lista vazia por "projeto sem vinculo" sao coisas diferentes, e confundi-las
  // faria a tela piscar "canal sem conta vinculada" em todo carregamento.
  const [loadedSources, setLoadedSources] = React.useState<{
    projectId: string;
    sources: MetricSourcePair[];
  } | null>(null);
  const [loadedRun, setLoadedRun] = React.useState<{
    filters: DashboardFilters;
    results: Map<string, PanelResult>;
    error: string | null;
  } | null>(null);

  // Guarda contra resposta obsoleta fora de ordem: uma resposta antiga que
  // chegue depois da nova nao pode sobrescrever a nova (mesmo padrao do
  // ChatWorkspace).
  const sourcesToken = React.useRef(0);
  const resultsToken = React.useRef(0);

  const catalogById = React.useMemo(
    () => new Map(catalog.map((metric) => [metric.id, metric])),
    [catalog],
  );

  const projectId = filters.projectId;

  React.useEffect(() => {
    const token = ++sourcesToken.current;
    void (async () => {
      const sources = await listProjectSourcesAction(projectId);
      if (token === sourcesToken.current) {
        setLoadedSources({ projectId, sources });
      }
    })();
  }, [projectId]);

  React.useEffect(() => {
    const token = ++resultsToken.current;
    void (async () => {
      const run = await runDashboardAction(filters);
      if (token !== resultsToken.current) {
        return;
      }
      setLoadedRun({
        filters,
        results: new Map(run.results.map((result) => [result.id, result])),
        error: run.error,
      });
    })();
  }, [filters]);

  const sourcesLoaded = loadedSources?.projectId === projectId;
  const sources = sourcesLoaded ? loadedSources.sources : NO_SOURCES;
  const loading = loadedRun?.filters !== filters;
  const results = loadedRun?.results ?? EMPTY_RESULTS;
  const error = loading ? null : (loadedRun?.error ?? null);

  const linkedSources = React.useMemo(() => new Set(sources.map((pair) => pair.source)), [sources]);
  const channels = visibleChannels(filters.channel);
  const hasScope = sources.length > 0;
  const isLinked = (channelId: string) => !sourcesLoaded || linkedSources.has(channelId);

  const groups: Array<{ group: ChannelGroup; label: string; channels: typeof channels }> =
    CHANNEL_GROUPS.map((group) => ({
      group: group.id,
      label: group.label,
      channels: channels.filter((channel) => channel.group === group.id),
    })).filter((group) => group.channels.length > 0);

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h1 className="font-heading text-2xl font-semibold tracking-tight text-foreground">
          Dados
        </h1>
        <p className="text-sm text-muted-foreground">
          Trafego pago e organico do projeto, lado a lado.
        </p>
      </header>

      <DashboardFiltersBar
        filters={filters}
        projects={projects}
        sources={sources}
        onChange={setFilters}
      />

      {/* Anuncio do estado de carregamento para leitor de tela — o skeleton
          visual nao diz nada a quem nao ve a tela. */}
      <p role="status" className="sr-only">
        {loading ? 'Carregando metricas.' : 'Metricas atualizadas.'}
      </p>

      {error ? (
        <Alert variant="error" title="Nao foi possivel carregar o dashboard">
          <div className="flex flex-col items-start gap-3">
            <p>{error}</p>
            {/* Refazer = pedir os MESMOS filtros numa referencia nova. Como
                `loading` e derivado da identidade do pedido, isso ja recoloca a
                tela em carregamento sem um contador de recarga a parte. */}
            <Button size="sm" variant="outline" onClick={() => setFilters({ ...filters })}>
              Tentar novamente
            </Button>
          </div>
        </Alert>
      ) : null}

      {/* Projeto sem vinculo devolve VAZIO por design (fail-closed da F2-T7):
          a tela diz o que fazer em vez de mostrar quatro secoes zeradas. */}
      {sourcesLoaded && !hasScope ? (
        <Alert variant="info" title="Projeto sem fontes de dados vinculadas">
          Vincule ao menos uma conta (Meta Ads, Google Ads, Instagram ou Search Console) a este
          projeto para ver as metricas. Sem vinculo, nada e exibido — nunca os dados do tenant
          inteiro.
        </Alert>
      ) : null}

      <div className="flex flex-col gap-8" aria-busy={loading || undefined}>
        {groups.map((group) => (
          <div key={group.group} className="flex flex-col gap-6">
            <h2 className="font-heading text-sm font-semibold tracking-wide text-muted-foreground uppercase">
              {group.label}
            </h2>
            {group.channels.map((channel) => (
              <ChannelSection
                key={channel.id}
                channel={channel}
                results={results}
                catalog={catalogById}
                loading={loading}
                compare={filters.compare}
                linked={isLinked(channel.id)}
                filters={filters}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
