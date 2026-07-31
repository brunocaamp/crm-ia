import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { TenantContextService } from '../context/tenant-context.service';
import type { ProjectScopeService } from '../metrics/project-scope.service';
import { AiBffController } from './ai-bff.controller';
import type {
  AiClientService,
  AiMcpServersResponse,
  AiModelsResponse,
  ExplainMetricResult,
} from './ai-client.service';
import type { ExplainMetricDto } from './dto/explain-metric.dto';

// Unit spec (sem infra): prova que o proxy BFF repassa modelos e que o estado
// dos servers MCP e SEMPRE escopado ao tenant do contexto — nunca de query/body.
// O isolamento multi-tenant e o ponto critico (CLAUDE.md): cada tenant so pode
// pedir o proprio estado.
describe('AiBffController', () => {
  const models: AiModelsResponse = {
    object: 'list',
    data: [
      { id: 'fast', object: 'model', providers: ['openai'], available: true },
    ],
    tiers: { fast: ['gpt-4o-mini'] },
  };

  const explanation: ExplainMetricResult = {
    runId: 'run-1',
    status: 'completed',
    cached: false,
    reason: null,
    explanation: {
      summary: 'O investimento subiu 40% concentrado numa campanha.',
      factors: [],
      confidence: 'medium',
      sources: ['meta_ads'],
      caveats: [],
    },
  };

  const dto: ExplainMetricDto = {
    metric: 'spend',
    from: new Date('2026-06-01T00:00:00.000Z'),
    to: new Date('2026-06-29T00:00:00.000Z'),
    source: 'meta_ads',
    projectId: '11111111-1111-4111-8111-111111111111',
    filters: { level: 'account' },
    currentValue: 1400,
    previousValue: 1000,
  };

  // Cada dependencia e um jest.fn autonomo (padrao do repo): os asserts usam a
  // referencia direta, sem acessar o metodo pelo objeto (evita unbound-method).
  function make(
    tenantId: string,
    mcp: AiMcpServersResponse,
    scope: Array<{ source: string; accountId: string }> = [
      { source: 'meta_ads', accountId: 'act_1' },
    ],
  ) {
    const listModels = jest.fn(() => Promise.resolve(models));
    const listMcpServers = jest.fn(() => Promise.resolve(mcp));
    const explainMetric = jest.fn(() => Promise.resolve(explanation));
    const aiClient = {
      listModels,
      listMcpServers,
      explainMetric,
    } as unknown as AiClientService;

    const getTenantId = jest.fn(() => tenantId);
    const tenantContext = {
      getTenantId,
    } as unknown as TenantContextService;

    const resolve = jest.fn(() => Promise.resolve(scope));
    const scopes = { resolve } as unknown as ProjectScopeService;

    return {
      controller: new AiBffController(aiClient, tenantContext, scopes),
      listModels,
      listMcpServers,
      explainMetric,
      getTenantId,
      resolve,
    };
  }

  it('proxies the model catalog (tenant-agnostic)', async () => {
    const { controller, listModels } = make('tenant-a', {
      object: 'list',
      data: [],
    });
    await expect(controller.listModels()).resolves.toBe(models);
    expect(listModels).toHaveBeenCalledTimes(1);
  });

  it('scopes MCP servers to the tenant from context', async () => {
    const resp: AiMcpServersResponse = {
      object: 'list',
      data: [{ id: 'crm', url: 'http://x', scopes: [], authorized: true }],
    };
    const { controller, listMcpServers, getTenantId } = make('tenant-a', resp);
    await expect(controller.listMcpServers()).resolves.toBe(resp);
    expect(getTenantId).toHaveBeenCalledTimes(1);
    expect(listMcpServers).toHaveBeenCalledWith('tenant-a');
  });

  it('isolation: each tenant forwards only its own id, never the other', async () => {
    const empty: AiMcpServersResponse = { object: 'list', data: [] };
    const a = make('tenant-a', empty);
    const b = make('tenant-b', empty);
    await a.controller.listMcpServers();
    await b.controller.listMcpServers();
    expect(a.listMcpServers).toHaveBeenCalledWith('tenant-a');
    expect(a.listMcpServers).not.toHaveBeenCalledWith('tenant-b');
    expect(b.listMcpServers).toHaveBeenCalledWith('tenant-b');
    expect(b.listMcpServers).not.toHaveBeenCalledWith('tenant-a');
  });

  // --- POST /ai/explain-metric (F2-T12) ------------------------------------

  const empty: AiMcpServersResponse = { object: 'list', data: [] };

  it('runs the agent with the tenant from context and the panel scope', async () => {
    const { controller, explainMetric, resolve } = make('tenant-a', empty);

    await expect(controller.explainMetric(dto)).resolves.toBe(explanation);
    expect(resolve).toHaveBeenCalledWith('tenant-a', dto.projectId);
    expect(explainMetric).toHaveBeenCalledWith('tenant-a', dto);
  });

  it('isolation: the explanation never carries another tenant id', async () => {
    const a = make('tenant-a', empty);
    const b = make('tenant-b', empty);
    await a.controller.explainMetric(dto);
    await b.controller.explainMetric(dto);

    // Mesmo corpo, tenants diferentes: cada run so pode ver o proprio tenant.
    expect(a.explainMetric).toHaveBeenCalledWith('tenant-a', dto);
    expect(a.explainMetric).not.toHaveBeenCalledWith('tenant-b', dto);
    expect(a.resolve).toHaveBeenCalledWith('tenant-a', dto.projectId);
    expect(b.explainMetric).toHaveBeenCalledWith('tenant-b', dto);
    expect(b.resolve).toHaveBeenCalledWith('tenant-b', dto.projectId);
  });

  it('refuses a project with no linked sources BEFORE spending a run', async () => {
    // A F2-T7 responderia vazio (fail-closed) e o agente pagaria tokens para
    // explicar nada — o run nem chega a ser pedido.
    const { controller, explainMetric } = make('tenant-a', empty, []);

    await expect(controller.explainMetric(dto)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(explainMetric).not.toHaveBeenCalled();
  });

  it('project from another tenant is a 404 from the scope service, not a run', async () => {
    const { controller, explainMetric, resolve } = make('tenant-a', empty);
    resolve.mockRejectedValueOnce(
      new NotFoundException('Projeto nao encontrado'),
    );

    await expect(controller.explainMetric(dto)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(explainMetric).not.toHaveBeenCalled();
  });
});
