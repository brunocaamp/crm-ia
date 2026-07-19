import { Controller, Get } from '@nestjs/common';
import { trace } from '@opentelemetry/api';
import { AiClientService } from '../ai-client/ai-client.service';
import { Public } from '../authz/public.decorator';

interface TraceCorrelationResult {
  apiTraceId: string | null;
  aiTraceId: string | null;
  aiStatus: string;
}

@Controller('diagnostics')
export class DiagnosticsController {
  constructor(private readonly aiClient: AiClientService) {}

  // Prova real de "trace correlacionado entre api<->ai" (F0-T6): chama o
  // /health do services/ai (o header `traceparent` sai sozinho, injetado
  // pela auto-instrumentacao do OTel) e compara o trace_id da propria span
  // ativa com o que o services/ai devolveu no X-Trace-Id.
  @Public()
  @Get('trace')
  async traceCorrelation(): Promise<TraceCorrelationResult> {
    const span = trace.getActiveSpan();
    const apiTraceId = span ? span.spanContext().traceId : null;
    const aiResult = await this.aiClient.pingHealth();
    return {
      apiTraceId,
      aiTraceId: aiResult.traceId,
      aiStatus: aiResult.status,
    };
  }
}
