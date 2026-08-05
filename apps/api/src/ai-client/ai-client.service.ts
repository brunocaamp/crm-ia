import { HttpService } from '@nestjs/axios';
import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { AxiosError } from 'axios';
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

// --- Agente "Explain this metric" (F2-T11), consumido pelo BFF na F2-T12 ----

// O recorte da pergunta, em camelCase (contrato do BFF). A traducao para o
// snake_case do agente acontece num lugar so, logo abaixo.
export interface ExplainMetricInput {
  metric: string;
  from: Date;
  to: Date;
  source: string;
  accountId?: string;
  projectId: string;
  filters?: Record<string, string>;
  currentValue?: number;
  previousValue?: number;
}

export interface ExplanationFactor {
  dimension: string;
  entity: string;
  direction: 'increase' | 'decrease';
  evidence: string;
}

/** `output` do agente quando o run termina `completed` (ExplainMetricOutput). */
export interface MetricExplanation {
  summary: string;
  factors: ExplanationFactor[];
  confidence: 'high' | 'medium' | 'low';
  sources: string[];
  caveats: string[];
}

// Por que o run parou (StopReason do services/ai). Guardrail que dispara NAO e
// erro de sistema: o agente responde 200 com status="failed" e o motivo.
export type AgentStopReason =
  | 'max_iterations'
  | 'timeout'
  | 'cost_cap'
  | 'parse_retries_exhausted'
  | 'gateway_error'
  | 'tools_unavailable';

export interface ExplainMetricResult {
  runId: string;
  status: 'completed' | 'failed';
  /** Veio do cache de run (F2-T11) — o `runId` continua sendo o do run original. */
  cached: boolean;
  reason: AgentStopReason | null;
  explanation: MetricExplanation | null;
}

// Envelope cru do `POST /v1/agents/{name}/run`.
interface AgentRunEnvelope {
  run_id: string;
  agent: string;
  status: 'completed' | 'failed';
  output?: MetricExplanation | null;
  error?: string | null;
  reason?: AgentStopReason | null;
  cached?: boolean;
}

const EXPLAIN_AGENT = 'explain_metric';
const AUTOMATION_PARSER_AGENT = 'automation_parser';

// --- Parser NL -> spec de automacao (F3-T4), consumido pelo modulo automations -

// Uma entrada do catalogo de metricas que o BFF passa ao agente. Montada a
// partir do registro da F2-T7 (fonte unica) — o services/ai nao conhece o
// registro TS, entao ele viaja no input.
export interface AutomationCatalogEntry {
  id: string;
  label: string;
  description: string;
  unit: string;
  sources: string[];
  filter_dimensions: string[];
  available: boolean;
}

export interface AutomationParseAgentInput {
  utterance: string;
  catalog: AutomationCatalogEntry[];
  defaultTimezone?: string;
}

// A spec como o agente a devolve: snake_case (Python idiomatico). O modulo
// automations traduz para a forma camelCase que a `validateAutomationSpec`
// (F3-T3) espera — o TS e a autoridade unica da spec.
export interface ParsedAutomationSpecRaw {
  trigger: {
    type: 'cron' | 'event';
    expression?: string | null;
    timezone?: string | null;
    event_type?: string | null;
  };
  source: string;
  metric: string;
  condition: {
    operator: string;
    threshold: number;
    window_days?: number | null;
    filters?: Record<string, string> | null;
  };
  action: {
    type: string;
    message?: string | null;
    title?: string | null;
    board_id?: string | null;
    url?: string | null;
  };
  channels: string[];
  scope: { project_id?: string | null; account_id?: string | null };
}

interface AutomationParseOutput {
  kind: 'spec' | 'clarification';
  spec?: ParsedAutomationSpecRaw | null;
  suggested_name?: string | null;
  clarification?: string | null;
}

/** Resultado bruto do run do parser — o modulo automations valida e resume. */
export interface AutomationParseAgentResult {
  runId: string;
  status: 'completed' | 'failed';
  reason: AgentStopReason | null;
  cached: boolean;
  /** null quando `status='failed'` (o guardrail disparou antes da saida). */
  kind: 'spec' | 'clarification' | null;
  spec: ParsedAutomationSpecRaw | null;
  suggestedName: string | null;
  clarification: string | null;
}

// Mesmo racional do explainTimeoutMs: o parse e um run de agente (segundos),
// bem acima do timeout de 5s do HttpModule (proxies read-only da F1-T7).
function parseTimeoutMs(): number {
  const raw = Number(process.env.AI_AUTOMATION_PARSE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 60_000;
}

// ⚠️ O HttpModule deste modulo tem timeout de 5s, dimensionado para os proxies
// read-only da F1-T7. Um run de agente leva SEGUNDOS (o proprio agente tem
// timeout_seconds=90), entao esta chamada carrega o seu — com folga sobre o
// guardrail, para que quem corte a espera seja o agente (que devolve motivo),
// nao o axios (que devolve exceção).
function explainTimeoutMs(): number {
  const raw = Number(process.env.AI_EXPLAIN_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 120_000;
}

// Primeira chamada HTTP real de apps/api para services/ai. Usa HttpService
// (axios) — a auto-instrumentacao do OTel (tracing.ts) injeta o header
// `traceparent` sozinha em toda chamada feita por aqui.
@Injectable()
export class AiClientService {
  private readonly logger = new Logger(AiClientService.name);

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

  // BFF (F2-T12): roda o agente `explain_metric` (F2-T11) para UM tenant.
  //
  // O tenant vem do contexto no controller e viaja como header — nunca como
  // argumento do input, que e a fronteira dura da F2-T10: nenhum elo da cadeia
  // (agente -> tool MCP -> /internal/metrics -> RLS) aceita tenant do modelo.
  async explainMetric(
    tenantId: string,
    input: ExplainMetricInput,
  ): Promise<ExplainMetricResult> {
    const body = {
      input: {
        metric: input.metric,
        period_from: input.from.toISOString(),
        period_to: input.to.toISOString(),
        source: input.source,
        project_id: input.projectId,
        ...(input.accountId ? { account_id: input.accountId } : {}),
        ...(input.filters ? { filters: input.filters } : {}),
        ...(input.currentValue !== undefined
          ? { current_value: input.currentValue }
          : {}),
        ...(input.previousValue !== undefined
          ? { previous_value: input.previousValue }
          : {}),
      },
    };

    let envelope: AgentRunEnvelope;
    try {
      const response = await firstValueFrom(
        this.http.post<AgentRunEnvelope>(
          `/v1/agents/${EXPLAIN_AGENT}/run`,
          body,
          {
            headers: {
              'X-Tenant-Id': tenantId,
              'X-Project-Id': input.projectId,
            },
            timeout: explainTimeoutMs(),
          },
        ),
      );
      envelope = response.data;
    } catch (error) {
      // 🔒 Corpo de resposta de outro servico nunca e ecoado ao cliente (a
      // excecao da F2-T10 — ecoar o 400 — existia para o AGENTE corrigir o
      // argumento, nao para a tela). Aqui so o status vai para o log.
      const detail =
        error instanceof AxiosError
          ? error.response
            ? `status ${error.response.status}`
            : `sem resposta (${error.code ?? 'erro de rede'})`
          : 'erro desconhecido';
      this.logger.error(`falha ao rodar o agente ${EXPLAIN_AGENT}: ${detail}`);
      throw new BadGatewayException(
        'O servico de IA nao respondeu a explicacao.',
      );
    }

    // Guardrail que dispara volta como HTTP 200 + status="failed" (F1-T4) e
    // segue como resultado, nao como excecao: quem decide o que mostrar e a UI.
    return {
      runId: envelope.run_id,
      status: envelope.status,
      cached: envelope.cached === true,
      reason: envelope.reason ?? null,
      explanation:
        envelope.status === 'completed' ? (envelope.output ?? null) : null,
    };
  }

  // BFF (F3-T4): roda o agente `automation_parser` para traduzir uma frase em
  // spec. O tenant vem do contexto no controller e viaja como header (nunca no
  // input). O catalogo de metricas e montado pelo chamador (modulo automations)
  // a partir do registro TS e passa no input — o services/ai nao o conhece.
  //
  // Retorna o resultado BRUTO (spec snake_case ou clarification); a VALIDACAO
  // (F3-T3) e o resumo humano ficam no modulo automations, nunca aqui.
  async parseAutomation(
    tenantId: string,
    input: AutomationParseAgentInput,
  ): Promise<AutomationParseAgentResult> {
    const body = {
      input: {
        utterance: input.utterance,
        catalog: input.catalog,
        ...(input.defaultTimezone
          ? { default_timezone: input.defaultTimezone }
          : {}),
      },
    };

    let envelope: AgentRunEnvelope & { output?: AutomationParseOutput | null };
    try {
      const response = await firstValueFrom(
        this.http.post<
          AgentRunEnvelope & { output?: AutomationParseOutput | null }
        >(`/v1/agents/${AUTOMATION_PARSER_AGENT}/run`, body, {
          headers: { 'X-Tenant-Id': tenantId },
          timeout: parseTimeoutMs(),
        }),
      );
      envelope = response.data;
    } catch (error) {
      // 🔒 Corpo de resposta de outro servico nunca e ecoado (mesma regra do
      // explainMetric): so o status vai para o log.
      const detail =
        error instanceof AxiosError
          ? error.response
            ? `status ${error.response.status}`
            : `sem resposta (${error.code ?? 'erro de rede'})`
          : 'erro desconhecido';
      this.logger.error(
        `falha ao rodar o agente ${AUTOMATION_PARSER_AGENT}: ${detail}`,
      );
      throw new BadGatewayException(
        'O servico de IA nao respondeu a traducao da automacao.',
      );
    }

    const output =
      envelope.status === 'completed' ? (envelope.output ?? null) : null;
    return {
      runId: envelope.run_id,
      status: envelope.status,
      cached: envelope.cached === true,
      reason: envelope.reason ?? null,
      kind: output?.kind ?? null,
      spec: output?.spec ?? null,
      suggestedName: output?.suggested_name ?? null,
      clarification: output?.clarification ?? null,
    };
  }
}
