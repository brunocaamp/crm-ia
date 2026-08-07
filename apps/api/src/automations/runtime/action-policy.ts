import { Role, ROLE_RANK, roleSatisfies } from '../../authz/role';
import type { AutomationActionType } from '../spec/automation-spec';

// 🔒 Human-in-the-loop por nivel de risco (F3-T6). PURO, sem NestJS: e a regra
// que decide se um efeito colateral acontece sozinho, e regra dessa natureza
// precisa ser lida, revisada e testada sem subir nada.
//
// A escada tem tres degraus com semanticas DIFERENTES:
//   suggest    -> registra e avisa; NUNCA executa (nem com aprovacao)
//   approve    -> fica pendente ate um humano com papel suficiente aprovar
//   autonomous -> executa na hora, sob a responsabilidade de quem ativou

export const HITL_LEVELS = ['suggest', 'approve', 'autonomous'] as const;
export type HitlLevel = (typeof HITL_LEVELS)[number];

const LEVEL_RANK: Record<HitlLevel, number> = {
  suggest: 1,
  approve: 2,
  autonomous: 3,
};

export type ActionRisk = 'low' | 'high';

// 🔒 Risco e propriedade do TIPO DE ACAO, definida em codigo — nunca
// configuracao. Baixo risco = reversivel e dentro da nossa fronteira (uma
// notificacao se ignora, um card se apaga). Alto risco = efeito fora dela.
export const ACTION_RISK: Readonly<Record<AutomationActionType, ActionRisk>> = {
  notify: 'low',
  create_task: 'low',
  webhook: 'high',
};

// Tipos que o executor sabe realizar hoje (F3-T6). `webhook` esta fora de
// escopo do card e e recusado na ativacao — se ainda assim chegar ao worker,
// vira `unsupported` e nao executa.
export const SUPPORTED_ACTION_TYPES: readonly AutomationActionType[] = [
  'notify',
  'create_task',
];

// Sem linha de policy, o default e `approve`: recem-instalado, NADA roda
// sozinho. Autonomia e opt-in explicito do tenant, acao por acao.
export const DEFAULT_LEVEL: HitlLevel = 'approve';

// Teto por risco. 🔒 Acao de alto impacto NUNCA pode ser autonoma, mesmo que
// alguem grave `autonomous` na tabela.
const MAX_LEVEL_BY_RISK: Record<ActionRisk, HitlLevel> = {
  low: 'autonomous',
  high: 'approve',
};

// Piso do papel que pode aprovar, por risco. O default do baixo risco e
// Operador (quem opera o dia a dia); alto risco exige Gestor — o mesmo papel
// que ativa a automacao (F3-T3), porque aprovar e autorizar o efeito.
const DEFAULT_APPROVER_BY_RISK: Record<ActionRisk, Role> = {
  low: Role.OPERATOR,
  high: Role.MANAGER,
};
const MIN_APPROVER_BY_RISK: Record<ActionRisk, Role> = {
  low: Role.USER,
  high: Role.MANAGER,
};

export interface ActionPolicyRow {
  level: string;
  minApproverRole: string;
}

export interface ResolvedActionPolicy {
  actionType: AutomationActionType;
  risk: ActionRisk;
  level: HitlLevel;
  minApproverRole: Role;
  // `true` quando o valor gravado teve de ser rebaixado pelo teto de risco.
  clamped: boolean;
}

function isHitlLevel(value: unknown): value is HitlLevel {
  return (
    typeof value === 'string' &&
    (HITL_LEVELS as readonly string[]).includes(value)
  );
}

function isRoleValue(value: unknown): value is Role {
  return typeof value === 'string' && value in ROLE_RANK;
}

/**
 * Resolve a politica efetiva de um tipo de acao.
 *
 * 🔒 O clamp e aplicado AQUI (leitura), alem da validacao na escrita: se uma
 * linha invalida entrar na tabela por qualquer caminho — migracao manual, bug
 * futuro, banco adulterado — ela ainda assim nao produz execucao autonoma de
 * acao de alto risco nem aprovador abaixo do piso. Valor irreconhecivel cai no
 * default seguro, nunca em `autonomous`.
 */
export function resolveActionPolicy(
  actionType: AutomationActionType,
  row: ActionPolicyRow | null | undefined,
): ResolvedActionPolicy {
  const risk = ACTION_RISK[actionType] ?? 'high';
  const requested = isHitlLevel(row?.level) ? row.level : DEFAULT_LEVEL;
  const ceiling = MAX_LEVEL_BY_RISK[risk];
  const level =
    LEVEL_RANK[requested] > LEVEL_RANK[ceiling] ? ceiling : requested;

  const requestedRole = isRoleValue(row?.minApproverRole)
    ? row.minApproverRole
    : DEFAULT_APPROVER_BY_RISK[risk];
  const floor = MIN_APPROVER_BY_RISK[risk];
  const minApproverRole = roleSatisfies(requestedRole, floor)
    ? requestedRole
    : floor;

  return {
    actionType,
    risk,
    level,
    minApproverRole,
    clamped: level !== requested || minApproverRole !== requestedRole,
  };
}

/**
 * Valida o que o tenant pediu ANTES de gravar. Devolve a lista de erros (vazia
 * = ok) — mesmo contrato do `validateAutomationSpec`: acumula tudo e a camada
 * HTTP traduz para 400 com as mensagens.
 */
export function validateActionPolicy(
  actionType: AutomationActionType,
  input: { level: unknown; minApproverRole?: unknown },
): string[] {
  const errors: string[] = [];
  const risk = ACTION_RISK[actionType] ?? 'high';

  if (!isHitlLevel(input.level)) {
    errors.push(`nivel invalido: use um de ${HITL_LEVELS.join(', ')}`);
  } else if (LEVEL_RANK[input.level] > LEVEL_RANK[MAX_LEVEL_BY_RISK[risk]]) {
    errors.push(
      `acao ${actionType} e de risco ${risk}: nivel maximo permitido e "${MAX_LEVEL_BY_RISK[risk]}" (nunca autonoma)`,
    );
  }

  if (input.minApproverRole !== undefined) {
    if (!isRoleValue(input.minApproverRole)) {
      errors.push('papel de aprovacao invalido');
    } else if (
      !roleSatisfies(input.minApproverRole, MIN_APPROVER_BY_RISK[risk])
    ) {
      errors.push(
        `acao ${actionType} exige aprovador de papel ${MIN_APPROVER_BY_RISK[risk]} ou acima`,
      );
    }
  }
  return errors;
}

/** O papel do humano alcanca o exigido para aprovar esta acao? */
export function canApprove(role: Role, policy: ResolvedActionPolicy): boolean {
  return roleSatisfies(role, policy.minApproverRole);
}

/** Aprovar so faz sentido no degrau `approve` — sugestao nunca vira execucao. */
export function isApprovable(policy: ResolvedActionPolicy): boolean {
  return policy.level === 'approve';
}

export function isSupportedAction(actionType: string): boolean {
  return (SUPPORTED_ACTION_TYPES as readonly string[]).includes(actionType);
}

// Como uma ação NASCE no ledger e onde ela PARA. São coisas diferentes: uma
// ação autônoma nasce `pending` (nunca existe execução sem linha registrada) e
// só então vira `executed`.
export type PlannedActionStatus = 'unsupported' | 'suggested' | 'pending';
export type ActionDisposition = PlannedActionStatus | 'executed';

export interface PlannedAction {
  /** Status com que a linha de `automation_actions` é criada (F3-T6). */
  status: PlannedActionStatus;
  /** Desfecho: onde a ação para se nada mais acontecer. */
  disposition: ActionDisposition;
}

/**
 * O que aconteceria com uma ação sob esta política.
 *
 * 🔴 Fonte ÚNICA da escada para o executor (F3-T6) e para o sandbox (F3-T7):
 * o preview precisa dizer "isto ficaria esperando aprovação" com a mesma regra
 * que decide de verdade — e no mesmo vocabulário do ledger, não num paralelo.
 */
export function planAction(policy: ResolvedActionPolicy): PlannedAction {
  if (!isSupportedAction(policy.actionType)) {
    return { status: 'unsupported', disposition: 'unsupported' };
  }
  if (policy.level === 'autonomous') {
    return { status: 'pending', disposition: 'executed' };
  }
  if (policy.level === 'suggest') {
    return { status: 'suggested', disposition: 'suggested' };
  }
  return { status: 'pending', disposition: 'pending' };
}
