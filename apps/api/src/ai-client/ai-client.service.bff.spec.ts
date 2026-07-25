import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpModule } from '@nestjs/axios';
import { Test } from '@nestjs/testing';
import { AiClientService } from './ai-client.service';

// Server HTTP real (localhost, porta efemera) simulando os endpoints do gateway
// (GET /v1/models, GET /v1/mcp/servers) — mesmo estilo de ai-chat-client.service.spec.
// Prova o wire: caminho certo + repasse do header X-Tenant-Id no proxy MCP.
function startFakeGateway(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}

async function buildService(baseURL: string): Promise<AiClientService> {
  const moduleRef = await Test.createTestingModule({
    imports: [HttpModule.register({ baseURL, timeout: 5000 })],
    providers: [AiClientService],
  }).compile();
  return moduleRef.get(AiClientService);
}

describe('AiClientService BFF proxies', () => {
  it('GET /v1/models returns the model catalog as-is', async () => {
    const gateway = await startFakeGateway((req, res) => {
      expect(req.url).toBe('/v1/models');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            {
              id: 'gpt-4o',
              object: 'model',
              providers: ['openai'],
              available: true,
            },
          ],
          tiers: { fast: ['gpt-4o-mini'] },
        }),
      );
    });
    try {
      const service = await buildService(gateway.url);
      const models = await service.listModels();
      expect(models.data[0].id).toBe('gpt-4o');
      expect(models.tiers.fast).toEqual(['gpt-4o-mini']);
    } finally {
      await gateway.close();
    }
  });

  it('GET /v1/mcp/servers forwards the tenant as X-Tenant-Id header', async () => {
    let receivedTenant: string | undefined;
    const gateway = await startFakeGateway((req, res) => {
      expect(req.url).toBe('/v1/mcp/servers');
      receivedTenant = req.headers['x-tenant-id'] as string | undefined;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'crm', url: 'http://x', scopes: [], authorized: true }],
        }),
      );
    });
    try {
      const service = await buildService(gateway.url);
      const servers = await service.listMcpServers('tenant-xyz');
      expect(receivedTenant).toBe('tenant-xyz');
      expect(servers.data[0].id).toBe('crm');
    } finally {
      await gateway.close();
    }
  });
});
