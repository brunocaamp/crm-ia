import { getDefinition, resolve } from '../../metrics/registry/metric-registry';

// Núcleo declarativo da automação (F3-T3): a representação SEGURA que um dia vai
// rodar (F3-T5), não o texto livre (F3-T4). Este módulo é PURO — sem NestJS, sem
// banco — pelo mesmo motivo do `planQuery` (metrics/query/metric-plan.ts): é a
// FRONTEIRA de segurança (depois daqui a spec é dado confiável) e regra densa
// pede teste sem banco. Valida FORMA + REFERÊNCIA; nada aqui executa.
//
// 🔴 Conteúdo da spec é entrada do usuário/LLM: nunca é comando. Cross-check com
// o registro de métricas + allowlists fechadas; erros ACUMULADOS num só 400.

// --- Vocabulário fechado (allowlists) -------------------------------------

export const CONDITION_OPERATORS = [
  'gt',
  'gte',
  'lt',
  'lte',
  'eq',
  'neq',
] as const;
export type ConditionOperator = (typeof CONDITION_OPERATORS)[number];

export const AUTOMATION_CHANNELS = ['email', 'slack', 'in_app'] as const;
export type AutomationChannel = (typeof AUTOMATION_CHANNELS)[number];

export const AUTOMATION_ACTION_TYPES = [
  'notify',
  'create_task',
  'webhook',
] as const;
export type AutomationActionType = (typeof AUTOMATION_ACTION_TYPES)[number];

// Gatilhos por evento: allowlist curada — é o contrato que a F3-T5 vai assinar
// no bus. `datasource.connection.broken` já é emitido (F2-T1); `metrics.ingested`
// é o contrato para "novos dados chegaram, reavalie" que a F3-T5 passará a emitir
// no fim de uma rodada de ETL. Catálogo dinâmico por tenant fica fora de escopo.
export const AUTOMATION_EVENT_TYPES = [
  'metrics.ingested',
  'datasource.connection.broken',
] as const;
export type AutomationEventType = (typeof AUTOMATION_EVENT_TYPES)[number];

// --- Tipos da spec ---------------------------------------------------------

export type TriggerSpec =
  | { type: 'cron'; expression: string; timezone?: string }
  | { type: 'event'; eventType: AutomationEventType };

export interface ConditionSpec {
  operator: ConditionOperator;
  threshold: number;
  // Janela de avaliação (dias). Default aplicado na execução (F3-T5); aqui só
  // validamos que, se presente, é inteiro positivo.
  windowDays?: number;
  // Filtros de dimensão da métrica (ex.: { action_type: 'lead' }). Validados
  // contra a allowlist `filterDimensions` da métrica — igual ao planQuery.
  filters?: Record<string, string>;
}

export type ActionSpec =
  | { type: 'notify'; message?: string }
  | { type: 'create_task'; boardId?: string; title?: string }
  | { type: 'webhook'; url: string };

export interface ScopeSpec {
  projectId?: string;
  accountId?: string;
}

export interface AutomationSpec {
  trigger: TriggerSpec;
  source: string;
  metric: string;
  condition: ConditionSpec;
  action: ActionSpec;
  channels: AutomationChannel[];
  scope: ScopeSpec;
}

// Erro de spec inválida. O controller/serviço traduz para 400 (nunca 500):
// montar uma automação inválida é erro do chamador. Carrega TODAS as falhas.
export class AutomationSpecError extends Error {
  constructor(readonly errors: string[]) {
    super(`spec de automação inválida: ${errors.join('; ')}`);
    this.name = 'AutomationSpecError';
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// --- Validador de cron (puro, sem dependência) ----------------------------

// Campos do cron padrão de 5 posições e seus limites inclusivos. dow aceita 0 e
// 7 como domingo. Suporta `*`, `a`, `a-b`, `a-b/n`, `*/n` e listas `x,y,z`.
const CRON_FIELDS: ReadonlyArray<{ name: string; min: number; max: number }> = [
  { name: 'minuto', min: 0, max: 59 },
  { name: 'hora', min: 0, max: 23 },
  { name: 'dia-do-mês', min: 1, max: 31 },
  { name: 'mês', min: 1, max: 12 },
  { name: 'dia-da-semana', min: 0, max: 7 },
];

function validateCronField(raw: string, min: number, max: number): boolean {
  return raw.split(',').every((part) => {
    if (part === '') return false;
    let range = part;
    let step: number | null = null;
    const slash = part.split('/');
    if (slash.length === 2) {
      range = slash[0];
      const s = Number(slash[1]);
      if (!Number.isInteger(s) || s <= 0) return false;
      step = s;
    } else if (slash.length !== 1) {
      return false;
    }
    if (range === '*') return true; // `*` ou `*/n`
    if (step !== null && !range.includes('-')) return false; // `5/2` é inválido
    const bounds = range.split('-');
    if (bounds.length > 2) return false;
    const nums = bounds.map(Number);
    if (nums.some((n) => !Number.isInteger(n) || n < min || n > max)) {
      return false;
    }
    if (bounds.length === 2 && nums[0] > nums[1]) return false;
    return true;
  });
}

export function validateCron(expression: string): boolean {
  if (typeof expression !== 'string') return false;
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  return CRON_FIELDS.every((field, i) =>
    validateCronField(fields[i], field.min, field.max),
  );
}

// --- Validação da spec -----------------------------------------------------

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class Collector {
  readonly errors: string[] = [];
  add(message: string): void {
    this.errors.push(message);
  }
}

function validateTrigger(raw: unknown, c: Collector): void {
  if (!isObject(raw)) {
    c.add('gatilho (trigger) é obrigatório e deve ser um objeto');
    return;
  }
  if (raw.type === 'cron') {
    if (typeof raw.expression !== 'string' || !validateCron(raw.expression)) {
      c.add(
        'gatilho cron: `expression` deve ser um cron de 5 campos válido (ex.: "0 9 * * 1")',
      );
    }
    if (raw.timezone !== undefined && typeof raw.timezone !== 'string') {
      c.add('gatilho cron: `timezone` deve ser texto');
    }
  } else if (raw.type === 'event') {
    if (
      typeof raw.eventType !== 'string' ||
      !(AUTOMATION_EVENT_TYPES as readonly string[]).includes(raw.eventType)
    ) {
      c.add(
        `gatilho de evento: \`eventType\` deve ser um de ${AUTOMATION_EVENT_TYPES.join(', ')}`,
      );
    }
  } else {
    c.add('gatilho (trigger): `type` deve ser "cron" ou "event"');
  }
}

// Valida métrica+fonte e devolve as dimensões de filtro válidas (para a condição
// checar seus `filters`). Reusa o registro (única fonte de verdade das métricas).
function validateSourceAndMetric(
  source: unknown,
  metric: unknown,
  c: Collector,
): readonly string[] {
  if (typeof metric !== 'string' || metric === '') {
    c.add('`metric` é obrigatória');
    return [];
  }
  const definition = getDefinition(metric);
  if (!definition) {
    c.add(`métrica desconhecida: ${metric}`);
    return [];
  }
  const resolved = resolve(definition);
  if (typeof source !== 'string' || source === '') {
    c.add('`source` (fonte) é obrigatória');
    return resolved.filterDimensions;
  }
  if (!resolved.sources.includes(source)) {
    c.add(
      `a fonte ${source} não emite a métrica ${metric} (fontes válidas: ${
        resolved.sources.join(', ') || 'nenhuma'
      })`,
    );
  }
  return resolved.filterDimensions;
}

function validateCondition(
  raw: unknown,
  filterDimensions: readonly string[],
  c: Collector,
): void {
  if (!isObject(raw)) {
    c.add('condição (condition) é obrigatória e deve ser um objeto');
    return;
  }
  if (
    typeof raw.operator !== 'string' ||
    !(CONDITION_OPERATORS as readonly string[]).includes(raw.operator)
  ) {
    c.add(
      `condição: \`operator\` deve ser um de ${CONDITION_OPERATORS.join(', ')}`,
    );
  }
  if (typeof raw.threshold !== 'number' || !Number.isFinite(raw.threshold)) {
    c.add('condição: `threshold` deve ser um número');
  }
  if (
    raw.windowDays !== undefined &&
    (!Number.isInteger(raw.windowDays) || (raw.windowDays as number) <= 0)
  ) {
    c.add('condição: `windowDays` deve ser um inteiro positivo');
  }
  if (raw.filters !== undefined) {
    if (!isObject(raw.filters)) {
      c.add('condição: `filters` deve ser um objeto');
    } else {
      for (const [key, value] of Object.entries(raw.filters)) {
        if (!filterDimensions.includes(key)) {
          c.add(
            `condição: dimensão de filtro inválida "${key}" (válidas: ${
              filterDimensions.join(', ') || 'nenhuma'
            })`,
          );
        } else if (typeof value !== 'string' || value.trim() === '') {
          c.add(`condição: valor de filtro vazio para "${key}"`);
        }
      }
    }
  }
}

function validateAction(raw: unknown, c: Collector): void {
  if (!isObject(raw)) {
    c.add('ação (action) é obrigatória e deve ser um objeto');
    return;
  }
  if (
    typeof raw.type !== 'string' ||
    !(AUTOMATION_ACTION_TYPES as readonly string[]).includes(raw.type)
  ) {
    c.add(
      `ação: \`type\` deve ser um de ${AUTOMATION_ACTION_TYPES.join(', ')}`,
    );
    return;
  }
  if (raw.type === 'webhook') {
    if (typeof raw.url !== 'string' || !/^https?:\/\/.+/i.test(raw.url)) {
      c.add('ação webhook: `url` deve ser uma URL http(s)');
    }
  }
  if (raw.type === 'create_task') {
    if (
      raw.boardId !== undefined &&
      (typeof raw.boardId !== 'string' || !UUID_RE.test(raw.boardId))
    ) {
      c.add('ação create_task: `boardId`, se presente, deve ser um UUID');
    }
    if (raw.title !== undefined && typeof raw.title !== 'string') {
      c.add('ação create_task: `title` deve ser texto');
    }
  }
  if (
    raw.type === 'notify' &&
    raw.message !== undefined &&
    typeof raw.message !== 'string'
  ) {
    c.add('ação notify: `message` deve ser texto');
  }
}

function validateChannels(raw: unknown, action: unknown, c: Collector): void {
  const list = raw === undefined ? [] : raw; // channels é opcional (default [])
  if (!Array.isArray(list)) {
    c.add('`channels` deve ser uma lista');
    return;
  }
  for (const channel of list) {
    if (
      typeof channel !== 'string' ||
      !(AUTOMATION_CHANNELS as readonly string[]).includes(channel)
    ) {
      c.add(
        `canal inválido: ${String(channel)} (válidos: ${AUTOMATION_CHANNELS.join(', ')})`,
      );
    }
  }
  // Notificar sem canal não faz sentido — a notificação não teria destino.
  if (isObject(action) && action.type === 'notify' && list.length === 0) {
    c.add('ação notify exige ao menos um canal em `channels`');
  }
}

function validateScope(raw: unknown, c: Collector): void {
  if (raw === undefined) return; // escopo é opcional = tenant inteiro
  if (!isObject(raw)) {
    c.add('escopo (scope) deve ser um objeto');
    return;
  }
  if (
    raw.projectId !== undefined &&
    (typeof raw.projectId !== 'string' || !UUID_RE.test(raw.projectId))
  ) {
    c.add('escopo: `projectId`, se presente, deve ser um UUID');
  }
  if (raw.accountId !== undefined && typeof raw.accountId !== 'string') {
    c.add('escopo: `accountId` deve ser texto');
  }
}

/**
 * Valida a spec declarativa e devolve a versão TIPADA (a mesma estrutura, agora
 * confiável). Acumula todos os erros e lança `AutomationSpecError` (→ 400) com a
 * lista. Só valida forma + referência ao registro/allowlists — nada executa.
 */
export function validateAutomationSpec(input: unknown): AutomationSpec {
  const c = new Collector();
  if (!isObject(input)) {
    throw new AutomationSpecError(['a spec deve ser um objeto JSON']);
  }

  validateTrigger(input.trigger, c);
  const filterDimensions = validateSourceAndMetric(
    input.source,
    input.metric,
    c,
  );
  validateCondition(input.condition, filterDimensions, c);
  validateAction(input.action, c);
  validateChannels(input.channels, input.action, c);
  validateScope(input.scope, c);

  if (c.errors.length > 0) {
    throw new AutomationSpecError(c.errors);
  }
  // Já validado: a forma bate com AutomationSpec. `channels` default = [].
  return {
    ...(input as unknown as AutomationSpec),
    channels: (input.channels as AutomationChannel[]) ?? [],
    scope: (input.scope as ScopeSpec | undefined) ?? {},
  };
}
