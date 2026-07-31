import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpModule } from '@nestjs/axios';
import { BadGatewayException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AiClientService, type ExplainMetricInput } from './ai-client.service';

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

// --- Agente "Explain this metric" (F2-T12) ---------------------------------

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => resolve(raw));
  });
}

const input: ExplainMetricInput = {
  metric: 'spend',
  from: new Date('2026-06-01T00:00:00.000Z'),
  to: new Date('2026-06-29T00:00:00.000Z'),
  source: 'meta_ads',
  accountId: 'act_1',
  projectId: 'proj-1',
  filters: { level: 'account' },
  currentValue: 1400,
  previousValue: 1000,
};

describe('AiClientService.explainMetric', () => {
  it('POSTs the run with the tenant header and the input in snake_case', async () => {
    let received: { url?: string; tenant?: string; body?: unknown } = {};
    const gateway = await startFakeGateway((req, res) => {
      void readBody(req).then((raw) => {
        received = {
          url: req.url,
          tenant: req.headers['x-tenant-id'] as string,
          body: JSON.parse(raw) as unknown,
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            run_id: 'run-7',
            agent: 'explain_metric',
            status: 'completed',
            output: {
              summary: 'Uma campanha puxou o gasto.',
              factors: [
                {
                  dimension: 'campaign_id',
                  entity: '123',
                  direction: 'increase',
                  evidence: 'spend 1400 vs 1000',
                },
              ],
              confidence: 'medium',
              sources: ['meta_ads'],
              caveats: ['Somado sem conversao de moeda.'],
            },
            usage: {
              iterations: 3,
              prompt_tokens: 10,
              completion_tokens: 5,
              cost_usd: 0.01,
            },
          }),
        );
      });
    });
    try {
      const service = await buildService(gateway.url);
      const result = await service.explainMetric('tenant-xyz', input);

      expect(received.url).toBe('/v1/agents/explain_metric/run');
      expect(received.tenant).toBe('tenant-xyz');
      // 🔒 O tenant viaja no HEADER; nenhum campo do input o carrega (F2-T10).
      expect(received.body).toEqual({
        input: {
          metric: 'spend',
          period_from: '2026-06-01T00:00:00.000Z',
          period_to: '2026-06-29T00:00:00.000Z',
          source: 'meta_ads',
          project_id: 'proj-1',
          account_id: 'act_1',
          filters: { level: 'account' },
          current_value: 1400,
          previous_value: 1000,
        },
      });
      expect(result.runId).toBe('run-7');
      expect(result.status).toBe('completed');
      expect(result.explanation?.factors[0].entity).toBe('123');
      expect(result.explanation?.caveats).toEqual([
        'Somado sem conversao de moeda.',
      ]);
      expect(result.cached).toBe(false);
    } finally {
      await gateway.close();
    }
  });

  it('a guardrail that fires is a RESULT, not an exception (HTTP 200)', async () => {
    const gateway = await startFakeGateway((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          run_id: 'run-8',
          agent: 'explain_metric',
          status: 'failed',
          reason: 'cost_cap',
          error: 'custo estourou o teto do run',
          usage: {
            iterations: 2,
            prompt_tokens: 1,
            completion_tokens: 1,
            cost_usd: 0.1,
          },
        }),
      );
    });
    try {
      const service = await buildService(gateway.url);
      const result = await service.explainMetric('tenant-xyz', input);
      expect(result.status).toBe('failed');
      expect(result.reason).toBe('cost_cap');
      expect(result.explanation).toBeNull();
    } finally {
      await gateway.close();
    }
  });

  it('cached run keeps the ORIGINAL run id and says so', async () => {
    const gateway = await startFakeGateway((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          run_id: 'run-original',
          agent: 'explain_metric',
          status: 'completed',
          cached: true,
          output: {
            summary: 'Mesma resposta de antes.',
            factors: [],
            confidence: 'low',
            sources: [],
            caveats: [],
          },
          usage: {
            iterations: 1,
            prompt_tokens: 0,
            completion_tokens: 0,
            cost_usd: 0,
          },
        }),
      );
    });
    try {
      const service = await buildService(gateway.url);
      const result = await service.explainMetric('tenant-xyz', input);
      expect(result.cached).toBe(true);
      expect(result.runId).toBe('run-original');
    } finally {
      await gateway.close();
    }
  });

  it('never echoes the AI service body: any non-2xx becomes a clean 502', async () => {
    const gateway = await startFakeGateway((req, res) => {
      res.writeHead(422, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'input invalido: period_from ...', code: 'x' },
        }),
      );
    });
    try {
      const service = await buildService(gateway.url);
      await expect(
        service.explainMetric('tenant-xyz', input),
      ).rejects.toBeInstanceOf(BadGatewayException);
      await expect(service.explainMetric('tenant-xyz', input)).rejects.toThrow(
        'O servico de IA nao respondeu a explicacao.',
      );
    } finally {
      await gateway.close();
    }
  });

  it('optional fields are omitted, never sent as null', async () => {
    let body: { input?: Record<string, unknown> } = {};
    const gateway = await startFakeGateway((req, res) => {
      void readBody(req).then((raw) => {
        body = JSON.parse(raw) as { input?: Record<string, unknown> };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            run_id: 'run-9',
            agent: 'explain_metric',
            status: 'completed',
            output: {
              summary: 's',
              factors: [],
              confidence: 'low',
              sources: [],
              caveats: [],
            },
            usage: {
              iterations: 1,
              prompt_tokens: 0,
              completion_tokens: 0,
              cost_usd: 0,
            },
          }),
        );
      });
    });
    try {
      const service = await buildService(gateway.url);
      await service.explainMetric('tenant-xyz', {
        metric: 'clicks',
        from: input.from,
        to: input.to,
        source: 'gsc',
        projectId: 'proj-1',
      });
      expect(Object.keys(body.input ?? {}).sort()).toEqual([
        'metric',
        'period_from',
        'period_to',
        'project_id',
        'source',
      ]);
    } finally {
      await gateway.close();
    }
  });
});
