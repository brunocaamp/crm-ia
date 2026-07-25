import type { TenantContextService } from '../context/tenant-context.service';
import { AiBffController } from './ai-bff.controller';
import type {
  AiClientService,
  AiMcpServersResponse,
  AiModelsResponse,
} from './ai-client.service';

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

  // Cada dependencia e um jest.fn autonomo (padrao do repo): os asserts usam a
  // referencia direta, sem acessar o metodo pelo objeto (evita unbound-method).
  function make(tenantId: string, mcp: AiMcpServersResponse) {
    const listModels = jest.fn(() => Promise.resolve(models));
    const listMcpServers = jest.fn(() => Promise.resolve(mcp));
    const aiClient = {
      listModels,
      listMcpServers,
    } as unknown as AiClientService;

    const getTenantId = jest.fn(() => tenantId);
    const tenantContext = {
      getTenantId,
    } as unknown as TenantContextService;

    return {
      controller: new AiBffController(aiClient, tenantContext),
      listModels,
      listMcpServers,
      getTenantId,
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
});
