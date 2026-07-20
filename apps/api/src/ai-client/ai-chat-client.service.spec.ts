import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AiChatClientService,
  type GatewayChunk,
} from './ai-chat-client.service';

// Server HTTP real (localhost, porta efemera) simulando o wire format do AI
// Gateway (F1-T1) — sem rede externa, sem chave, sem custo. Mesmo espirito do
// fakeredis usado em services/ai: prova o comportamento real do protocolo
// sem depender de infra externa.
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

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) {
    items.push(item);
  }
  return items;
}

describe('AiChatClientService', () => {
  let originalUrl: string | undefined;

  beforeEach(() => {
    originalUrl = process.env.AI_SERVICE_URL;
  });

  afterEach(() => {
    process.env.AI_SERVICE_URL = originalUrl;
  });

  it('streams and parses SSE chunks, forwarding tenant/project/session headers', async () => {
    let receivedHeaders: Record<string, unknown> = {};
    let receivedBody: unknown;
    const gateway = await startFakeGateway((req, res) => {
      receivedHeaders = req.headers;
      let raw = '';
      req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      req.on('end', () => {
        receivedBody = JSON.parse(raw);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-4o-mini","provider":"openai","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n',
        );
        res.write(
          'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-4o-mini","provider":"openai","choices":[{"index":0,"delta":{"content":"oi"}}]}\n\n',
        );
        res.write(
          'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"gpt-4o-mini","provider":"openai","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7,"cost_usd":0.000003}}\n\n',
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });

    process.env.AI_SERVICE_URL = gateway.url;
    const client = new AiChatClientService();
    const result = await client.streamChatCompletion({
      tenantId: 'tenant-1',
      projectId: 'project-1',
      sessionId: 'conv-1',
      model: 'balanced',
      messages: [{ role: 'user', content: 'oi' }],
    });

    expect(result.kind).toBe('stream');
    if (result.kind !== 'stream') throw new Error('expected stream');
    const chunks = await collect<GatewayChunk>(result.chunks);

    expect(chunks).toHaveLength(3);
    expect(chunks[1].choices[0].delta.content).toBe('oi');
    expect(chunks[2].usage?.total_tokens).toBe(7);
    expect(receivedHeaders['x-tenant-id']).toBe('tenant-1');
    expect(receivedHeaders['x-project-id']).toBe('project-1');
    expect(receivedHeaders['x-session-id']).toBe('conv-1');
    expect(receivedBody).toEqual({
      model: 'balanced',
      messages: [{ role: 'user', content: 'oi' }],
      stream: true,
    });

    await gateway.close();
  });

  it('returns a typed error result for a pre-stream JSON error (e.g. cost cap)', async () => {
    const gateway = await startFakeGateway((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'cost cap atingido',
            type: 'cost_cap',
            code: 'cost_cap_exceeded',
          },
        }),
      );
    });

    process.env.AI_SERVICE_URL = gateway.url;
    const client = new AiChatClientService();
    const result = await client.streamChatCompletion({
      tenantId: 'tenant-1',
      projectId: 'project-1',
      sessionId: 'conv-1',
      model: 'balanced',
      messages: [{ role: 'user', content: 'oi' }],
    });

    expect(result.kind).toBe('error');
    if (result.kind !== 'error') throw new Error('expected error');
    expect(result.status).toBe(429);
    expect(result.body.error.code).toBe('cost_cap_exceeded');

    await gateway.close();
  });

  it('falls back to a synthetic error body when the response is not valid JSON', async () => {
    const gateway = await startFakeGateway((_req, res) => {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('upstream gateway boom');
    });

    process.env.AI_SERVICE_URL = gateway.url;
    const client = new AiChatClientService();
    const result = await client.streamChatCompletion({
      tenantId: 'tenant-1',
      projectId: 'project-1',
      sessionId: 'conv-1',
      model: 'balanced',
      messages: [{ role: 'user', content: 'oi' }],
    });

    expect(result.kind).toBe('error');
    if (result.kind !== 'error') throw new Error('expected error');
    expect(result.status).toBe(502);
    expect(result.body.error.code).toBe('invalid_response');
    expect(result.body.error.message).toContain('upstream gateway boom');

    await gateway.close();
  });

  it('createEmbedding: forwards inputs and returns embeddings ordered by index', async () => {
    let receivedBody: unknown;
    let receivedHeaders: Record<string, unknown> = {};
    const gateway = await startFakeGateway((req, res) => {
      receivedHeaders = req.headers;
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        receivedBody = JSON.parse(raw);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            model: 'text-embedding-3-large',
            provider: 'openai',
            // fora de ordem de proposito: o client deve reordenar por index
            data: [
              { index: 1, embedding: [0.4, 0.5] },
              { index: 0, embedding: [0.1, 0.2] },
            ],
            usage: { prompt_tokens: 4, total_tokens: 4 },
          }),
        );
      });
    });

    process.env.AI_SERVICE_URL = gateway.url;
    const client = new AiChatClientService();
    const result = await client.createEmbedding(
      ['a', 'b'],
      'text-embedding-3-large',
      {
        tenantId: 'tenant-1',
        projectId: 'project-1',
      },
    );

    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(result.embeddings).toEqual([
      [0.1, 0.2],
      [0.4, 0.5],
    ]);
    expect(receivedHeaders['x-tenant-id']).toBe('tenant-1');
    expect(receivedHeaders['x-project-id']).toBe('project-1');
    expect(receivedBody).toEqual({
      model: 'text-embedding-3-large',
      input: ['a', 'b'],
    });

    await gateway.close();
  });

  it('createEmbedding: returns a typed error on a gateway error status', async () => {
    const gateway = await startFakeGateway((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'sem provedor',
            type: 'gateway_error',
            code: 'no_provider_available',
          },
        }),
      );
    });

    process.env.AI_SERVICE_URL = gateway.url;
    const client = new AiChatClientService();
    const result = await client.createEmbedding(
      ['x'],
      'text-embedding-3-large',
      {
        tenantId: 'tenant-1',
      },
    );

    expect(result.kind).toBe('error');
    if (result.kind !== 'error') throw new Error('expected error');
    expect(result.status).toBe(503);
    expect(result.body.error.code).toBe('no_provider_available');

    await gateway.close();
  });

  it('createChatCompletion: returns content/usage from a non-stream completion', async () => {
    let receivedBody: unknown;
    const gateway = await startFakeGateway((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        receivedBody = JSON.parse(raw);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-x',
            object: 'chat.completion',
            model: 'gpt-4o-mini',
            provider: 'openai',
            choices: [
              {
                message: { role: 'assistant', content: 'resumo' },
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 2,
              total_tokens: 12,
            },
          }),
        );
      });
    });

    process.env.AI_SERVICE_URL = gateway.url;
    const client = new AiChatClientService();
    const result = await client.createChatCompletion(
      [{ role: 'user', content: 'resuma isso' }],
      'fast',
      { tenantId: 'tenant-1' },
    );

    expect(result.kind).toBe('ok');
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(result.content).toBe('resumo');
    expect(result.provider).toBe('openai');
    expect(receivedBody).toEqual({
      model: 'fast',
      messages: [{ role: 'user', content: 'resuma isso' }],
      stream: false,
    });

    await gateway.close();
  });
});
