import type { TenantDbService } from '../db/tenant-db.service';
import { AutomationKillSwitchService } from './kill-switch.service';

// O botao de emergencia. O que importa provar aqui e o comportamento em caso de
// duvida — um kill switch que "abre" quando falha nao e um kill switch.

function build(rows: unknown[] | Error) {
  const withTenant = jest.fn(() =>
    rows instanceof Error ? Promise.reject(rows) : Promise.resolve(rows),
  );
  const tenantDb = { withTenant } as unknown as TenantDbService;
  return new AutomationKillSwitchService(tenantDb);
}

describe('AutomationKillSwitchService', () => {
  const original = { ...process.env };
  afterEach(() => {
    process.env = { ...original };
  });

  it('liberado quando nao ha linha nem env', async () => {
    delete process.env.AUTOMATIONS_KILL_SWITCH;
    const service = build([]);
    expect(await service.stoppedFor('tenant-A')).toEqual({
      stopped: false,
      scope: null,
      reason: null,
    });
  });

  it('linha do tenant parada bloqueia, com o motivo registrado', async () => {
    const service = build([{ stopped: true, reason: 'incidente 42' }]);
    expect(await service.stoppedFor('tenant-A')).toEqual({
      stopped: true,
      scope: 'tenant',
      reason: 'incidente 42',
    });
  });

  it('env global para TODOS os tenants sem nem consultar o banco', async () => {
    process.env.AUTOMATIONS_KILL_SWITCH = 'true';
    const service = build(new Error('banco fora do ar'));
    const state = await service.stoppedFor('tenant-A');
    expect(state.stopped).toBe(true);
    expect(state.scope).toBe('global');
  });

  it('🔒 FAIL-SAFE: leitura indisponivel = PARADO', async () => {
    // Uma automacao que deixa de rodar e incidente de produto; uma que roda
    // depois de alguem apertar o botao e incidente de seguranca.
    delete process.env.AUTOMATIONS_KILL_SWITCH;
    const service = build(new Error('conexao recusada'));
    const state = await service.stoppedFor('tenant-A');
    expect(state.stopped).toBe(true);
    expect(state.scope).toBe('unavailable');
  });

  it('valor de env desligado nao bloqueia', async () => {
    process.env.AUTOMATIONS_KILL_SWITCH = 'false';
    const service = build([]);
    expect((await service.stoppedFor('tenant-A')).stopped).toBe(false);
  });
});
