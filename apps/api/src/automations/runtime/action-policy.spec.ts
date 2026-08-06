import { Role } from '../../authz/role';
import {
  canApprove,
  isApprovable,
  isSupportedAction,
  resolveActionPolicy,
  validateActionPolicy,
} from './action-policy';

// 🔒 A matriz nivel × acao × papel. Se algum destes testes cair, alguma coisa
// passou a poder rodar sozinha (ou ser aprovada por quem nao devia).

describe('resolveActionPolicy', () => {
  it('sem policy configurada, o default e `approve` (nada roda sozinho)', () => {
    for (const type of ['notify', 'create_task', 'webhook'] as const) {
      expect(resolveActionPolicy(type, null).level).toBe('approve');
    }
  });

  it('baixo risco pode ser autonomo QUANDO o tenant permite', () => {
    const policy = resolveActionPolicy('notify', {
      level: 'autonomous',
      minApproverRole: 'operator',
    });
    expect(policy.level).toBe('autonomous');
    expect(policy.risk).toBe('low');
    expect(policy.clamped).toBe(false);
  });

  it('🔒 alto risco NUNCA vira autonomo, nem com `autonomous` gravado', () => {
    // Defesa em profundidade: a validacao de escrita ja recusaria, mas uma
    // linha adulterada/migrada a mao tambem nao pode virar execucao autonoma.
    const policy = resolveActionPolicy('webhook', {
      level: 'autonomous',
      minApproverRole: 'operator',
    });
    expect(policy.level).toBe('approve');
    expect(policy.clamped).toBe(true);
  });

  it('🔒 alto risco tem piso de aprovador em GESTOR', () => {
    const policy = resolveActionPolicy('webhook', {
      level: 'approve',
      minApproverRole: 'user',
    });
    expect(policy.minApproverRole).toBe(Role.MANAGER);
    expect(policy.clamped).toBe(true);
  });

  it('valor irreconhecivel cai no default seguro, nunca em autonomo', () => {
    const policy = resolveActionPolicy('notify', {
      level: 'sempre' as unknown as string,
      minApproverRole: 'chefe',
    });
    expect(policy.level).toBe('approve');
    expect(policy.minApproverRole).toBe(Role.OPERATOR);
  });

  it('`suggest` e preservado (degrau mais conservador)', () => {
    expect(
      resolveActionPolicy('create_task', {
        level: 'suggest',
        minApproverRole: 'operator',
      }).level,
    ).toBe('suggest');
  });
});

describe('validateActionPolicy', () => {
  it('aceita autonomo para baixo risco', () => {
    expect(validateActionPolicy('notify', { level: 'autonomous' })).toEqual([]);
  });

  it('recusa autonomo para alto risco, com o motivo', () => {
    const errors = validateActionPolicy('webhook', { level: 'autonomous' });
    expect(errors.join(' ')).toMatch(/nunca autonoma/);
  });

  it('recusa nivel desconhecido', () => {
    expect(validateActionPolicy('notify', { level: 'talvez' })).toHaveLength(1);
  });

  it('recusa aprovador abaixo do piso de risco alto', () => {
    const errors = validateActionPolicy('webhook', {
      level: 'approve',
      minApproverRole: 'operator',
    });
    expect(errors.join(' ')).toMatch(/manager/);
  });

  it('acumula todos os erros de uma vez', () => {
    expect(
      validateActionPolicy('webhook', {
        level: 'autonomous',
        minApproverRole: 'user',
      }),
    ).toHaveLength(2);
  });
});

describe('canApprove (matriz papel × acao)', () => {
  const lowDefault = resolveActionPolicy('notify', null); // aprovador: operator
  const highDefault = resolveActionPolicy('webhook', null); // aprovador: manager

  it.each([
    [Role.USER, false, false],
    [Role.OPERATOR, true, false],
    [Role.MANAGER, true, true],
    [Role.ADMIN, true, true],
  ])('%s: baixo=%s alto=%s', (role, low, high) => {
    expect(canApprove(role, lowDefault)).toBe(low);
    expect(canApprove(role, highDefault)).toBe(high);
  });

  it('o tenant pode EXIGIR mais que o default (nunca menos que o piso)', () => {
    const strict = resolveActionPolicy('notify', {
      level: 'approve',
      minApproverRole: 'admin',
    });
    expect(canApprove(Role.MANAGER, strict)).toBe(false);
    expect(canApprove(Role.ADMIN, strict)).toBe(true);
  });
});

describe('isApprovable', () => {
  it('🔒 sugestao NUNCA e aprovavel (senao seria igual ao degrau de cima)', () => {
    expect(
      isApprovable(
        resolveActionPolicy('notify', {
          level: 'suggest',
          minApproverRole: 'admin',
        }),
      ),
    ).toBe(false);
  });

  it('so o degrau `approve` abre a porta do clique', () => {
    expect(isApprovable(resolveActionPolicy('notify', null))).toBe(true);
    expect(
      isApprovable(
        resolveActionPolicy('notify', {
          level: 'autonomous',
          minApproverRole: 'operator',
        }),
      ),
    ).toBe(false);
  });
});

describe('isSupportedAction', () => {
  it('notify e create_task sao os tipos que o executor realiza (F3-T6)', () => {
    expect(isSupportedAction('notify')).toBe(true);
    expect(isSupportedAction('create_task')).toBe(true);
    expect(isSupportedAction('webhook')).toBe(false);
  });
});
