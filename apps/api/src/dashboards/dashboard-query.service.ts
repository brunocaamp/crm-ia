import { Injectable, NotFoundException } from '@nestjs/common';
import {
  MetricQueryService,
  type QueryOptions,
} from '../metrics/metric-query.service';
import { ProjectScopeService } from '../metrics/project-scope.service';
import {
  MetricQueryError,
  type MetricScopePair,
} from '../metrics/query/metric-plan';
import { DashboardCacheService } from './dashboard-cache.service';
import type { DashboardPanelDto } from './dto/dashboard-query.dto';

const DEFAULT_MAX_PANELS = 20;

function maxPanels(): number {
  const value = Number(process.env.DASHBOARD_MAX_PANELS ?? '');
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_MAX_PANELS;
}

// Lote acima do teto e erro do chamador (400), nao 500 — mesma convencao do
// MetricQueryError na F2-T7.
export class DashboardQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DashboardQueryError';
  }
}

export interface DashboardPanelResult {
  id: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

// Orquestra a camada semantica (F2-T7) em lote (F2-T8): 1 chamada HTTP -> N
// paineis, cada um exatamente UMA (ou duas, para timeseries/breakdown/compare)
// idas ao banco — nunca proporcional ao volume de dado por tras da metrica
// (isso ja e responsabilidade do builder SQL da F2-T7). As duas otimizacoes
// que fazem "numero controlado de queries" ser verdade:
//
//  1. escopo de projeto resolvido UMA VEZ por projectId (nao por painel);
//  2. cache Redis por painel, chave inclui tenant + escopo RESOLVIDO.
@Injectable()
export class DashboardQueryService {
  constructor(
    private readonly metrics: MetricQueryService,
    private readonly scopes: ProjectScopeService,
    private readonly cache: DashboardCacheService,
  ) {}

  async run(
    tenantId: string,
    panels: readonly DashboardPanelDto[],
  ): Promise<DashboardPanelResult[]> {
    const cap = maxPanels();
    if (panels.length > cap) {
      throw new DashboardQueryError(
        `no maximo ${cap} paineis por consulta (recebido ${panels.length})`,
      );
    }

    // Preenchido de forma SINCRONA no .map abaixo, antes de qualquer await:
    // dois paineis do mesmo projeto pegam a MESMA promise, entao o lote nunca
    // dispara duas leituras de project_metric_sources para o mesmo vinculo.
    const scopeCache = new Map<string, Promise<MetricScopePair[]>>();
    const scopeFor = (
      projectId: string | undefined,
    ): Promise<MetricScopePair[]> | null => {
      if (!projectId) {
        return null;
      }
      let promise = scopeCache.get(projectId);
      if (!promise) {
        promise = this.scopes.resolve(tenantId, projectId);
        scopeCache.set(projectId, promise);
      }
      return promise;
    };

    const settled = await Promise.allSettled(
      panels.map((panel) =>
        this.runPanel(tenantId, panel, scopeFor(panel.projectId)),
      ),
    );

    return settled.map((result, index) => {
      const id = panels[index].id;
      if (result.status === 'fulfilled') {
        return { id, ok: true, data: result.value };
      }
      const error: unknown = result.reason;
      // Erro do chamador (metrica/dimensao invalida, projeto inexistente) fica
      // isolado no proprio painel — um widget quebrado nao derruba o
      // dashboard inteiro. Erro inesperado (bug) sobe de verdade: nao vira
      // "painel com erro" silencioso (CLAUDE.md — erros explicitos).
      if (
        error instanceof MetricQueryError ||
        error instanceof NotFoundException
      ) {
        return { id, ok: false, error: error.message };
      }
      throw error;
    });
  }

  private async runPanel(
    tenantId: string,
    panel: DashboardPanelDto,
    scopePromise: Promise<MetricScopePair[]> | null,
  ): Promise<unknown> {
    const scope = scopePromise ? await scopePromise : undefined;
    const options: QueryOptions = scope !== undefined ? { scope } : {};

    const cacheKey = this.cacheKeyFor(tenantId, panel, scope);
    const cached = await this.cache.get(cacheKey);
    if (cached !== null) {
      return cached;
    }

    const data = await this.dispatch(tenantId, panel, options);
    await this.cache.set(cacheKey, data);
    return data;
  }

  // `id` (chave de correlacao da UI) fica FORA do hash: dois widgets pedindo a
  // mesma metrica devem compartilhar cache. `scope` entra JA RESOLVIDO (nao o
  // projectId cru) — se o projeto for reconfigurado, o hash muda e a proxima
  // consulta ja le o vinculo novo, mesmo dentro do TTL.
  private cacheKeyFor(
    tenantId: string,
    panel: DashboardPanelDto,
    scope: MetricScopePair[] | undefined,
  ): string {
    return this.cache.key(tenantId, {
      shape: panel.shape,
      metric: panel.metric,
      from: panel.from.toISOString(),
      to: panel.to.toISOString(),
      granularity: panel.granularity ?? null,
      bucket: panel.bucket ?? null,
      source: panel.source ?? null,
      accountId: panel.accountId ?? null,
      filters: panel.filters ?? null,
      dimension: panel.dimension ?? null,
      limit: panel.limit ?? null,
      order: panel.order ?? null,
      previous: panel.previous
        ? {
            from: panel.previous.from.toISOString(),
            to: panel.previous.to.toISOString(),
          }
        : null,
      scope: scope ?? null,
    });
  }

  private dispatch(
    tenantId: string,
    panel: DashboardPanelDto,
    options: QueryOptions,
  ): Promise<unknown> {
    switch (panel.shape) {
      case 'value':
        return this.metrics.value(tenantId, panel, options);
      case 'timeseries':
        return this.metrics.timeseries(tenantId, panel, options);
      case 'breakdown':
        if (!panel.dimension) {
          throw new MetricQueryError(
            'breakdown exige "dimension" (dimensao para quebrar a metrica)',
          );
        }
        return this.metrics.breakdown(
          tenantId,
          { ...panel, breakdown: panel.dimension },
          options,
        );
      case 'compare':
        return this.metrics.compare(tenantId, panel, panel.previous, options);
    }
  }
}
