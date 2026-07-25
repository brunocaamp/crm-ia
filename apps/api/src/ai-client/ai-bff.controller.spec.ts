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
    data: [{ id: 'fast', object: 'model', providers: ['openai'], available: true }],
    tiers: { fast: ['gpt-4o-mini'] },
  };

  function make(tenantId: string, mcp: AiMcpServersResponse) {
    const aiClient = {
      listModels: jest.fn().mockResolvedValue(models),
      listMcpServers: jest.fn().mockResolvedValue(mcp),
    } as unknown as jest.Mocked<AiClientService>;
    const tenantContext = {
      getTenantId: jest.fn().mockReturnValue(tenantId),
    } as unknown as jest.Mocked<TenantContextService>;
    return {
      controller: new AiBffController(aiClient, tenantContext),
      aiClient,
      tenantContext,
    };
  }

  it('proxies the model catalog (tenant-agnostic)', async () => {
    const { controller, aiClient } = make('tenant-a', { object: 'list', data: [] });
    await expect(controller.listModels()).resolves.toBe(models);
    expect(aiClient.listModels).toHaveBeenCalledTimes(1);
  });

  it('scopes MCP servers to the tenant from context', async () => {
    const resp: AiMcpServersResponse = {
      object: 'list',
      data: [{ id: 'crm', url: 'http://x', scopes: [], authorized: true }],
    };
    const { controller, aiClient, tenantContext } = make('tenant-a', resp);
    await expect(controller.listMcpServers()).resolves.toBe(resp);
    expect(tenantContext.getTenantId).toHaveBeenCalledTimes(1);
    expect(aiClient.listMcpServers).toHaveBeenCalledWith('tenant-a');
  });

  it('isolation: each tenant forwards only its own id, never the other', async () => {
    const empty: AiMcpServersResponse = { object: 'list', data: [] };
    const a = make('tenant-a', empty);
    const b = make('tenant-b', empty);
    await a.controller.listMcpServers();
    await b.controller.listMcpServers();
    expect(a.aiClient.listMcpServers).toHaveBeenCalledWith('tenant-a');
    expect(a.aiClient.listMcpServers).not.toHaveBeenCalledWith('tenant-b');
    expect(b.aiClient.listMcpServers).toHaveBeenCalledWith('tenant-b');
    expect(b.aiClient.listMcpServers).not.toHaveBeenCalledWith('tenant-a');
  });
});
