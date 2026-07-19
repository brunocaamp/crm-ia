import { HttpService } from '@nestjs/axios';
import { Injectable } from '@nestjs/common';
import { firstValueFrom } from 'rxjs';

export interface AiHealthResult {
  status: string;
  traceId: string | null;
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
}
