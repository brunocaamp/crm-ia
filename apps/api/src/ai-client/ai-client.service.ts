import { HttpService } from '@nestjs/axios';
import { Injectable } from '@nestjs/common';
import { firstValueFrom } from 'rxjs';

export interface AiHealthResult {
  status: string;
  traceId: string | null;
}

// Catalogo de modelos exposto pelo gateway (F1-T1: GET /v1/models). `available`
// = alguma rota do modelo tem chave configurada; `tiers` mapeia fast/balanced/
// deep -> lista de modelos canonicos. Repassado cru ao frontend (BFF, F1-T7).
export interface AiModelInfo {
  id: string;
  object: string;
  providers: string[];
  available: boolean;
}

export interface AiModelsResponse {
  object: string;
  data: AiModelInfo[];
  tiers: Record<string, string[]>;
}

// Estado dos servers MCP para um tenant (F1-T5: GET /v1/mcp/servers). `authorized`
// diz se o tenant ja concluiu o fluxo OAuth (ou se e um server estatico de 1a
// parte, sempre autorizado — F1-T6).
export interface AiMcpServerInfo {
  id: string;
  url: string;
  scopes: string[];
  authorized: boolean;
}

export interface AiMcpServersResponse {
  object: string;
  data: AiMcpServerInfo[];
}

// Primeira chamada HTTP real de apps/api para services/ai. Usa HttpService
// (axios) — a auto-instrumentacao do OTel (tracing.ts) injeta o header
// `traceparent` sozinha em toda chamada feita por aqui.
@Injectable()
export class AiClientService {
  constructor(private readonly http: HttpService) {}

  async pingHealth(): Promise<AiHealthResult> {
    const response = await firstValueFrom(
      this.http.get<{ status: string }>('/health'),
    );
    const headers: unknown = response.headers;
    const traceId =
      headers && typeof headers === 'object'
        ? (headers as Record<string, unknown>)['x-trace-id']
        : undefined;
    return {
      status: response.data.status,
      traceId: typeof traceId === 'string' ? traceId : null,
    };
  }

  // BFF (F1-T7): lista de modelos do gateway. Tenant-agnostico — a
  // disponibilidade depende so das chaves de provedor configuradas no servico
  // de IA, nao do tenant.
  async listModels(): Promise<AiModelsResponse> {
    const response = await firstValueFrom(
      this.http.get<AiModelsResponse>('/v1/models'),
    );
    return response.data;
  }

  // BFF (F1-T7): estado dos servers MCP para UM tenant. O `tenantId` vem SEMPRE
  // do contexto de tenant no controller (nunca de query/body) e viaja como
  // header `X-Tenant-Id` — mesmo contrato que o gateway espera (F1-T5).
  async listMcpServers(tenantId: string): Promise<AiMcpServersResponse> {
    const response = await firstValueFrom(
      this.http.get<AiMcpServersResponse>('/v1/mcp/servers', {
        headers: { 'X-Tenant-Id': tenantId },
      }),
    );
    return response.data;
  }
}
