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
}
