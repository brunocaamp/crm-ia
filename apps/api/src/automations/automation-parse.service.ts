import { Injectable } from '@nestjs/common';
import {
  AiClientService,
  type AgentStopReason,
  type AutomationCatalogEntry,
  type ParsedAutomationSpecRaw,
} from '../ai-client/ai-client.service';
import { listMetrics } from '../metrics/registry/metric-registry';
import { describeAutomationSpec } from './spec/describe-automation';
import {
  AutomationSpecError,
  validateAutomationSpec,
  type AutomationSpec,
} from './spec/automation-spec';

// Desfecho da traducao de uma frase em automacao (F3-T4). Quatro casos, nao um:
//  - `parsed`: virou uma spec VALIDA; carrega o resumo humano para confirmacao.
//  - `needs_clarification`: a frase era ambigua; o agente devolveu uma pergunta.
//  - `invalid`: o agente montou algo, mas nao passou na validacao (F3-T3) — os
//    erros voltam para a tela (nunca vira uma automacao silenciosamente errada).
//  - `failed`: um guardrail do run disparou (HTTP 200 no services/ai, F1-T4).
export type AutomationParseResult =
  | {
      status: 'parsed';
      spec: AutomationSpec;
      summary: string;
      suggestedName: string | null;
      cached: boolean;
    }
  | { status: 'needs_clarification'; question: string; cached: boolean }
  | { status: 'invalid'; errors: string[] }
  | { status: 'failed'; reason: AgentStopReason | null };

// Traduz a spec crua do agente (snake_case) para a forma que a
// `validateAutomationSpec` (F3-T3, camelCase) espera. Passagem defensiva: se o
// modelo produziu algo incoerente, o validador rejeita — este mapa nao "conserta".
function toSpecInput(raw: ParsedAutomationSpecRaw): unknown {
  const trigger =
    raw.trigger.type === 'event'
      ? { type: 'event', eventType: raw.trigger.event_type ?? '' }
      : {
          type: 'cron',
          expression: raw.trigger.expression ?? '',
          ...(raw.trigger.timezone ? { timezone: raw.trigger.timezone } : {}),
        };

  const condition = {
    operator: raw.condition.operator,
    threshold: raw.condition.threshold,
    ...(raw.condition.window_days != null
      ? { windowDays: raw.condition.window_days }
      : {}),
    ...(raw.condition.filters ? { filters: raw.condition.filters } : {}),
  };

  let action: Record<string, unknown>;
  switch (raw.action.type) {
    case 'create_task':
      action = {
        type: 'create_task',
        ...(raw.action.board_id ? { boardId: raw.action.board_id } : {}),
        ...(raw.action.title ? { title: raw.action.title } : {}),
      };
      break;
    case 'webhook':
      action = { type: 'webhook', url: raw.action.url ?? '' };
      break;
    default:
      // notify (e qualquer tipo desconhecido — o validador filtra o resto).
      action = {
        type: raw.action.type,
        ...(raw.action.message ? { message: raw.action.message } : {}),
      };
  }

  const scope = {
    ...(raw.scope.project_id ? { projectId: raw.scope.project_id } : {}),
    ...(raw.scope.account_id ? { accountId: raw.scope.account_id } : {}),
  };

  return {
    trigger,
    source: raw.source,
    metric: raw.metric,
    condition,
    action,
    channels: raw.channels,
    scope,
  };
}

// Parser NL -> spec (F3-T4). Orquestra: monta o catalogo do registro (F2-T7),
// roda o agente pelo BFF (`AiClientService`), VALIDA a saida (F3-T3, fronteira de
// seguranca — a spec do LLM e dado nao-confiavel) e, so entao, renderiza o resumo
// deterministico. NADA e persistido nem ativado aqui: a confirmacao humana e o
// `POST /automations` (draft) + ativacao (MANAGER), gates que ja existem.
@Injectable()
export class AutomationParseService {
  constructor(private readonly aiClient: AiClientService) {}

  private catalog(): AutomationCatalogEntry[] {
    return listMetrics().map((metric) => ({
      id: metric.id,
      label: metric.label,
      description: metric.description,
      unit: metric.unit,
      sources: [...metric.sources],
      filter_dimensions: [...metric.filterDimensions],
      available: metric.available,
    }));
  }

  async parse(
    tenantId: string,
    utterance: string,
  ): Promise<AutomationParseResult> {
    const result = await this.aiClient.parseAutomation(tenantId, {
      utterance,
      catalog: this.catalog(),
    });

    // Guardrail que disparou (200 + status='failed', F1-T4): nao e erro de
    // sistema; o motivo vai para a UI.
    if (result.status !== 'completed') {
      return { status: 'failed', reason: result.reason };
    }

    if (result.kind === 'clarification') {
      return {
        status: 'needs_clarification',
        question:
          result.clarification ??
          'Preciso de mais detalhes para montar a automacao.',
        cached: result.cached,
      };
    }

    if (result.kind !== 'spec' || !result.spec) {
      // Saida coerente com kind='spec' e garantida pelo agente; defesa extra.
      return { status: 'invalid', errors: ['o parser nao devolveu uma spec'] };
    }

    try {
      const spec = validateAutomationSpec(toSpecInput(result.spec));
      return {
        status: 'parsed',
        spec,
        summary: describeAutomationSpec(spec),
        suggestedName: result.suggestedName,
        cached: result.cached,
      };
    } catch (error) {
      if (error instanceof AutomationSpecError) {
        return { status: 'invalid', errors: error.errors };
      }
      throw error;
    }
  }
}
