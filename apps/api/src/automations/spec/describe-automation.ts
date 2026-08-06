import { getDefinition } from '../../metrics/registry/metric-registry';
import type {
  AutomationChannel,
  AutomationSpec,
  ConditionOperator,
  TriggerSpec,
} from './automation-spec';

// Renderiza uma spec VALIDADA (F3-T3) como uma frase de confirmacao em PT-BR.
//
// 🔴 Esta e a camada que o humano le antes de confirmar ("Vou checar o CPL todo
// dia as 9h e avisar no app se passar de 50 — confirma?"). Ela e uma funcao PURA
// da spec — nunca vem do LLM. Se o texto pudesse divergir da spec, o usuario
// confirmaria uma automacao diferente da que vai rodar (mesmo padrao da F2-T12:
// o resumo tem de descrever exatamente o que a estrutura faz).
//
// Recebe a spec JA validada; nao valida nada. Campos desconhecidos caem em um
// fallback honesto em vez de inventar (ex.: cron incomum vira "conforme o cron").

// Nomes amigaveis das fontes. Fallback = o proprio id (nunca inventa rotulo).
const SOURCE_LABELS: Readonly<Record<string, string>> = {
  meta_ads: 'Meta Ads',
  google_ads: 'Google Ads',
  instagram_insights: 'Instagram',
  gsc: 'Search Console',
};

const OPERATOR_PHRASES: Readonly<Record<ConditionOperator, string>> = {
  gt: 'passar de',
  gte: 'atingir ou passar de',
  lt: 'ficar abaixo de',
  lte: 'ficar em ou abaixo de',
  eq: 'for igual a',
  neq: 'for diferente de',
};

// As mesmas comparações no passado — para descrever o que JÁ aconteceu numa
// execução ("o CPL ficou em 62,50 e passou de 50"). Duas tabelas em vez de
// conjugar na hora: tradução é dado, não lógica.
const OPERATOR_OUTCOME_PHRASES: Readonly<Record<ConditionOperator, string>> = {
  gt: 'passou de',
  gte: 'atingiu',
  lt: 'ficou abaixo de',
  lte: 'ficou em ou abaixo de',
  eq: 'ficou igual a',
  neq: 'ficou diferente de',
};

const CHANNEL_PHRASES: Readonly<Record<AutomationChannel, string>> = {
  in_app: 'no app',
  email: 'por e-mail',
  slack: 'no Slack',
};

const WEEKDAYS: readonly string[] = [
  'domingo',
  'segunda-feira',
  'terca-feira',
  'quarta-feira',
  'quinta-feira',
  'sexta-feira',
  'sabado',
];

const EVENT_PHRASES: Readonly<Record<string, string>> = {
  'metrics.ingested': 'quando novos dados forem ingeridos',
  'datasource.connection.broken': 'quando uma conexao de dados quebrar',
};

function metricLabel(metric: string): string {
  return getDefinition(metric)?.label ?? metric;
}

function metricUnit(metric: string): string | undefined {
  return getDefinition(metric)?.unit;
}

// Numero como o usuario escreveria em pt-BR; para percentuais (ctr etc.), "%".
function formatThreshold(value: number, unit: string | undefined): string {
  const text = new Intl.NumberFormat('pt-BR', {
    maximumFractionDigits: 2,
  }).format(value);
  return unit === 'percent' ? `${text}%` : text;
}

function describeFilters(filters: Record<string, string> | undefined): string {
  if (!filters) return '';
  const entries = Object.entries(filters);
  if (entries.length === 0) return '';
  const parts = entries.map(([key, value]) => `${key} = ${value}`);
  return ` (${parts.join(', ')})`;
}

// Humaniza os casos comuns de cron; o resto cai num fallback que mostra o cron
// cru (honesto — melhor "conforme o cron X" do que uma traducao errada).
function describeCron(expression: string): string {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5)
    return `conforme o agendamento (cron \`${expression}\`)`;
  const [min, hour, dom, month, dow] = fields;

  const everyN = (field: string): number | null => {
    const match = /^\*\/(\d+)$/.exec(field);
    return match ? Number(match[1]) : null;
  };

  // A cada N minutos / a cada hora.
  if (hour === '*' && dom === '*' && month === '*' && dow === '*') {
    const stepMin = everyN(min);
    if (stepMin) return `a cada ${stepMin} minutos`;
    if (min === '0') return 'a cada hora';
  }

  // Horario fixo (min e hour numericos), diario ou num dia da semana.
  const minNum = Number(min);
  const hourNum = Number(hour);
  const fixedTime =
    Number.isInteger(minNum) &&
    Number.isInteger(hourNum) &&
    min !== '*' &&
    hour !== '*';
  if (fixedTime && dom === '*' && month === '*') {
    const time =
      minNum === 0
        ? `${hourNum}h`
        : `${hourNum}h${String(minNum).padStart(2, '0')}`;
    if (dow === '*') return `todo dia as ${time}`;
    const dayNum = Number(dow);
    if (Number.isInteger(dayNum) && dayNum >= 0 && dayNum <= 7) {
      return `toda ${WEEKDAYS[dayNum === 7 ? 0 : dayNum]} as ${time}`;
    }
  }

  return `conforme o agendamento (cron \`${expression}\`)`;
}

function describeTrigger(trigger: TriggerSpec): string {
  if (trigger.type === 'cron') return describeCron(trigger.expression);
  return EVENT_PHRASES[trigger.eventType] ?? `no evento ${trigger.eventType}`;
}

function describeChannels(channels: readonly AutomationChannel[]): string {
  const phrases = channels.map((c) => CHANNEL_PHRASES[c]);
  if (phrases.length === 0) return '';
  if (phrases.length === 1) return phrases[0];
  return `${phrases.slice(0, -1).join(', ')} e ${phrases[phrases.length - 1]}`;
}

function describeAction(spec: AutomationSpec): string {
  const { action, channels } = spec;
  switch (action.type) {
    case 'notify': {
      const where = describeChannels(channels);
      return where ? `avisar voce ${where}` : 'avisar voce';
    }
    case 'create_task':
      return action.title
        ? `criar a tarefa "${action.title}"`
        : 'criar uma tarefa';
    case 'webhook':
      return 'chamar o webhook configurado';
  }
}

function describeScope(spec: AutomationSpec): string {
  const parts: string[] = [];
  if (spec.scope.projectId) parts.push(`projeto ${spec.scope.projectId}`);
  if (spec.scope.accountId) parts.push(`conta ${spec.scope.accountId}`);
  return parts.length > 0 ? ` — escopo: ${parts.join(', ')}` : '';
}

/**
 * Frase do que ACONTECEU numa execucao (F3-T5): o numero observado ao lado do
 * limiar. Tambem pura — a notificacao que a F3-T6 vai entregar descreve o
 * mesmo que o run gravou, nunca um texto gerado por modelo.
 */
export function describeAutomationOutcome(
  spec: AutomationSpec,
  observedValue: number | null,
): string {
  const unit = metricUnit(spec.metric);
  const sourceLabel = SOURCE_LABELS[spec.source] ?? spec.source;
  const metric = `${metricLabel(spec.metric)} (${sourceLabel})`;
  const threshold = formatThreshold(spec.condition.threshold, unit);
  if (observedValue === null) {
    return `${metric}: sem dado na janela avaliada.`;
  }
  return (
    `${metric} ficou em ${formatThreshold(observedValue, unit)} e ` +
    `${OPERATOR_OUTCOME_PHRASES[spec.condition.operator]} ${threshold}.`
  );
}

/**
 * Frase única de confirmação para uma spec VALIDADA. Determinística e pura:
 * a mesma spec sempre gera o mesmo texto, e o texto descreve exatamente o que
 * a automação fará.
 */
export function describeAutomationSpec(spec: AutomationSpec): string {
  const sourceLabel = SOURCE_LABELS[spec.source] ?? spec.source;
  const metric = `${metricLabel(spec.metric)} (${sourceLabel})${describeFilters(
    spec.condition.filters,
  )}`;
  const when = describeTrigger(spec.trigger);
  const operator = OPERATOR_PHRASES[spec.condition.operator];
  const threshold = formatThreshold(
    spec.condition.threshold,
    metricUnit(spec.metric),
  );
  const window = spec.condition.windowDays
    ? ` na janela de ${spec.condition.windowDays} dia(s)`
    : '';
  const action = describeAction(spec);
  const scope = describeScope(spec);

  return (
    `Vou checar ${metric} ${when}${window} e, se ${operator} ${threshold}, ` +
    `${action}${scope}.`
  );
}
