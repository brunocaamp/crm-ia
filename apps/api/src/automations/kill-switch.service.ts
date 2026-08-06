import { Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { automationKillSwitch } from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';

export type KillSwitchScope = 'global' | 'tenant' | 'unavailable';

export interface KillSwitchState {
  stopped: boolean;
  scope: KillSwitchScope | null;
  reason: string | null;
}

export type KillSwitchRow = typeof automationKillSwitch.$inferSelect;

// Kill switch de automações (F3-T5) — o botão de emergência. Duas camadas, as
// DUAS duráveis:
//
//  1. GLOBAL: env `AUTOMATIONS_KILL_SWITCH` (lida em runtime). Break-glass da
//     plataforma inteira, fora do alcance de qualquer request — não existe
//     endpoint que ligue isso, de propósito: um admin de um tenant não pode
//     parar os outros.
//  2. POR TENANT: linha em `automation_kill_switch` (RLS), ligada por um ADMIN
//     do próprio workspace. Postgres e não Redis DE PROPÓSITO: um switch
//     efêmero seria esquecido num flush/restart e as automações voltariam a
//     rodar sozinhas — exatamente o que um botão de emergência não pode fazer.
//
// 🔒 FAIL-SAFE: se a leitura falhar, o resultado é PARADO. Uma automação que
// deixa de rodar é um incidente de produto; uma automação que roda depois de
// alguém apertar o botão é um incidente de segurança.
@Injectable()
export class AutomationKillSwitchService {
  private readonly logger = new Logger(AutomationKillSwitchService.name);

  constructor(private readonly tenantDb: TenantDbService) {}

  /** Switch da plataforma. Lido em runtime — nunca capturado no boot. */
  globallyStopped(): boolean {
    const raw = (process.env.AUTOMATIONS_KILL_SWITCH ?? '')
      .trim()
      .toLowerCase();
    return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes';
  }

  /**
   * Estado efetivo para um tenant. Consultado no scheduler (não enfileira) E no
   * executor (não age) — as duas pontas, porque um run já enfileirado precisa
   * parar mesmo que o switch tenha sido ligado depois.
   */
  async stoppedFor(tenantId: string): Promise<KillSwitchState> {
    if (this.globallyStopped()) {
      return {
        stopped: true,
        scope: 'global',
        reason: 'kill switch global da plataforma ligado',
      };
    }
    try {
      const row = await this.find(tenantId);
      if (row?.stopped) {
        return { stopped: true, scope: 'tenant', reason: row.reason };
      }
      return { stopped: false, scope: null, reason: null };
    } catch (error) {
      // Fail-safe: sem certeza de que PODE rodar, não roda.
      this.logger.error(
        `nao foi possivel ler o kill switch do tenant ${tenantId}: ${
          error instanceof Error ? error.name : typeof error
        }`,
      );
      return {
        stopped: true,
        scope: 'unavailable',
        reason: 'kill switch indisponivel — execucao bloqueada por seguranca',
      };
    }
  }

  async find(tenantId: string): Promise<KillSwitchRow | null> {
    const [row] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select()
        .from(automationKillSwitch)
        .where(eq(automationKillSwitch.tenantId, tenantId)),
    );
    return row ?? null;
  }

  /** Estado completo para a API (o global aparece separado do do tenant). */
  async describe(tenantId: string): Promise<{
    globalStopped: boolean;
    tenantStopped: boolean;
    reason: string | null;
    updatedAt: Date | null;
  }> {
    const row = await this.find(tenantId);
    return {
      globalStopped: this.globallyStopped(),
      tenantStopped: row?.stopped ?? false,
      reason: row?.reason ?? null,
      updatedAt: row?.updatedAt ?? null,
    };
  }

  async set(
    tenantId: string,
    stopped: boolean,
    reason: string | null,
    updatedBy: string | null,
  ): Promise<KillSwitchRow> {
    const [row] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .insert(automationKillSwitch)
        .values({ tenantId, stopped, reason, updatedBy })
        .onConflictDoUpdate({
          target: automationKillSwitch.tenantId,
          set: { stopped, reason, updatedBy, updatedAt: new Date() },
        })
        .returning(),
    );
    this.logger.warn(
      `kill switch do tenant ${tenantId} => ${stopped ? 'PARADO' : 'liberado'}`,
    );
    return row;
  }
}
