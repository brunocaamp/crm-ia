import { Injectable } from '@nestjs/common';
import axios, { type AxiosInstance } from 'axios';
import { parseSseStream, streamToString } from './sse';

// Cliente dedicado ao streaming do AI Gateway (F1-T1). Axios cru (nao
// HttpModule/HttpService do ai-client.module.ts): o health check usa timeout
// curto (5s) e resposta bufferizada; aqui a resposta de um LLM pode legitimamente
// levar dezenas de segundos e o corpo e um stream, nao um JSON unico — sao
// perfis de uso incompativeis o suficiente para justificar duas instancias.
// A auto-instrumentacao OTel (F0-T6) patcha o modulo `http` do Node, nao uma
// instancia especifica de axios — o trace/span sai igual, sem depender do
// HttpService.

export interface GatewayChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface GatewayChunkDelta {
  role?: 'assistant';
  content?: string;
}

export interface GatewayChunkChoice {
  index: number;
  delta: GatewayChunkDelta;
  finish_reason?: string | null;
}

export interface GatewayUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost_usd?: number | null;
}

export interface GatewayChunk {
  id: string;
  object: string;
  created: number;
  model: string;
  provider: string;
  choices: GatewayChunkChoice[];
  usage?: GatewayUsage | null;
}

export interface GatewayErrorBody {
  error: { message: string; type: string; code: string };
}

export interface StreamChatParams {
  tenantId: string;
  projectId: string;
  sessionId: string;
  model: string;
  messages: GatewayChatMessage[];
}

export type GatewayStreamResult =
  | { kind: 'stream'; chunks: AsyncIterable<GatewayChunk> }
  | { kind: 'error'; status: number; body: GatewayErrorBody };

export interface GatewayContext {
  tenantId: string;
  projectId?: string;
  sessionId?: string;
}

export type EmbeddingResult =
  | { kind: 'ok'; embeddings: number[][] }
  | { kind: 'error'; status: number; body: GatewayErrorBody };

export type ChatResult =
  | {
      kind: 'ok';
      content: string;
      model: string;
      provider: string;
      usage: GatewayUsage;
    }
  | { kind: 'error'; status: number; body: GatewayErrorBody };

interface EmbeddingResponseBody {
  data: Array<{ index: number; embedding: number[] }>;
}

interface ChatCompletionBody {
  model: string;
  provider: string;
  choices: Array<{ message: { content: string } }>;
  usage: GatewayUsage;
}

function headers(ctx: GatewayContext): Record<string, string> {
  const h: Record<string, string> = { 'X-Tenant-Id': ctx.tenantId };
  if (ctx.projectId) h['X-Project-Id'] = ctx.projectId;
  if (ctx.sessionId) h['X-Session-Id'] = ctx.sessionId;
  return h;
}

@Injectable()
export class AiChatClientService {
  private readonly client: AxiosInstance;

  constructor() {
    this.client = axios.create({
      baseURL: process.env.AI_SERVICE_URL ?? 'http://localhost:8000',
      // Sem timeout: uma resposta de LLM pode legitimamente levar dezenas de
      // segundos, especialmente apos fallback entre provedores. Timeout de
      // infra (proxy/load balancer) e uma preocupacao separada, fora deste cliente.
      timeout: 0,
    });
  }

  async streamChatCompletion(
    params: StreamChatParams,
  ): Promise<GatewayStreamResult> {
    const response = await this.client.post(
      '/v1/chat/completions',
      { model: params.model, messages: params.messages, stream: true },
      {
        headers: {
          'X-Tenant-Id': params.tenantId,
          'X-Project-Id': params.projectId,
          'X-Session-Id': params.sessionId,
        },
        responseType: 'stream',
        // O gateway pode responder erro (JSON) ANTES de streamar, ex.: cost
        // cap ou modelo desconhecido — validateStatus:true deixa a gente
        // inspecionar o content-type e decidir, em vez do axios lancar.
        validateStatus: () => true,
      },
    );

    const rawContentType = (response.headers as Record<string, unknown>)[
      'content-type'
    ];
    const contentType =
      typeof rawContentType === 'string' ? rawContentType : '';
    const body = response.data as NodeJS.ReadableStream;

    if (!contentType.includes('text/event-stream')) {
      const raw = await streamToString(body);
      let parsed: GatewayErrorBody;
      try {
        parsed = JSON.parse(raw) as GatewayErrorBody;
      } catch {
        parsed = {
          error: {
            message: raw || 'resposta invalida do servico de IA',
            type: 'gateway_error',
            code: 'invalid_response',
          },
        };
      }
      return { kind: 'error', status: response.status, body: parsed };
    }

    return {
      kind: 'stream',
      chunks: parseSseStream(body) as AsyncIterable<GatewayChunk>,
    };
  }

  // Chamada nao-stream (bufferizada) — usada pela memoria/RAG (F1-T3), que
  // precisa do resultado inteiro, nao de um stream token a token.
  async createEmbedding(
    inputs: string[],
    model: string,
    ctx: GatewayContext,
  ): Promise<EmbeddingResult> {
    const response = await this.client.post<
      EmbeddingResponseBody | GatewayErrorBody
    >(
      '/v1/embeddings',
      { model, input: inputs },
      { headers: headers(ctx), validateStatus: () => true },
    );
    if (response.status >= 400) {
      return {
        kind: 'error',
        status: response.status,
        body: response.data as GatewayErrorBody,
      };
    }
    const data = (response.data as EmbeddingResponseBody).data;
    const embeddings = [...data]
      .sort((a, b) => a.index - b.index)
      .map((d) => d.embedding);
    return { kind: 'ok', embeddings };
  }

  async createChatCompletion(
    messages: GatewayChatMessage[],
    model: string,
    ctx: GatewayContext,
  ): Promise<ChatResult> {
    const response = await this.client.post<
      ChatCompletionBody | GatewayErrorBody
    >(
      '/v1/chat/completions',
      { model, messages, stream: false },
      { headers: headers(ctx), validateStatus: () => true },
    );
    if (response.status >= 400) {
      return {
        kind: 'error',
        status: response.status,
        body: response.data as GatewayErrorBody,
      };
    }
    const body = response.data as ChatCompletionBody;
    return {
      kind: 'ok',
      content: body.choices[0]?.message.content ?? '',
      model: body.model,
      provider: body.provider,
      usage: body.usage,
    };
  }
}
