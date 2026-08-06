import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { EVENT_BUS, type EventPublisher } from '../bus/event-bus.interface';
import { OutboundContextService } from '../context/outbound-context.service';
import { TenantContextService } from '../context/tenant-context.service';
import { automationVersions, automations, projects } from '../db/schema';
import { TenantDbService, type TenantTx } from '../db/tenant-db.service';
import { MetricQueryError } from '../metrics/query/metric-plan';
import {
  SUPPORTED_ACTION_TYPES,
  isSupportedAction,
} from './runtime/action-policy';
import { assertRunnable } from './runtime/metric-request';
import type { CreateAutomationDto } from './dto/create-automation.dto';
import type { UpdateAutomationDto } from './dto/update-automation.dto';
import {
  AUTOMATION_CREATED_TOPIC,
  AUTOMATION_DELETED_TOPIC,
  AUTOMATION_STATUS_CHANGED_TOPIC,
  AUTOMATION_UPDATED_TOPIC,
} from './automation.events';
import {
  AutomationSpecError,
  validateAutomationSpec,
  type AutomationSpec,
} from './spec/automation-spec';

type AutomationStatus = 'draft' | 'active' | 'paused';

// Limite de automações por tenant. Lido em RUNTIME (não em decorator/constante de
// build), mesmo padrão do DASHBOARD_MAX_PANELS — assim os testes sobrescrevem por
// env sem instância custom.
function maxPerTenant(): number {
  const value = Number(process.env.AUTOMATION_MAX_PER_TENANT ?? '');
  return Number.isInteger(value) && value > 0 ? value : 50;
}

// Transições de status permitidas. Editar a definição não muda o status; só
// ativar/pausar. Não se volta a 'draft'.
const ALLOWED_TRANSITIONS: Record<AutomationStatus, AutomationStatus[]> = {
  draft: ['active'],
  active: ['paused'],
  paused: ['active'],
};

// Automações (F3-T3): schema declarativo VALIDADO + versionamento + status +
// limite por tenant. tenantId sempre do contexto (nunca de body/query); toda
// query sob withTenant (RLS 2ª camada). Eventos publicados APÓS o commit.
// Execução (F3-T5) e NL (F3-T4) ficam fora — aqui é só a representação segura.
@Injectable()
export class AutomationsService {
  constructor(
    private readonly tenantDb: TenantDbService,
    private readonly tenantContext: TenantContextService,
    private readonly outboundContext: OutboundContextService,
    @Inject(EVENT_BUS) private readonly eventBus: EventPublisher,
  ) {}

  private get tenantId(): string {
    return this.tenantContext.getTenantId();
  }

  private get createdBy(): string | null {
    return this.tenantContext.getPrincipal()?.userId ?? null;
  }

  async list() {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, (tx) =>
      tx.select().from(automations).orderBy(asc(automations.createdAt)),
    );
  }

  async findOne(id: string) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, (tx) => this.loadOne(tx, id));
  }

  async listVersions(id: string) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.loadOne(tx, id); // 404 se a automação não é do tenant
      return tx
        .select()
        .from(automationVersions)
        .where(eq(automationVersions.automationId, id))
        .orderBy(desc(automationVersions.version));
    });
  }

  async getVersion(id: string, version: number) {
    const tenantId = this.tenantId;
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.loadOne(tx, id);
      const [row] = await tx
        .select()
        .from(automationVersions)
        .where(
          and(
            eq(automationVersions.automationId, id),
            eq(automationVersions.version, version),
          ),
        );
      if (!row) {
        throw new NotFoundException('Versao nao encontrada');
      }
      return row;
    });
  }

  async create(dto: CreateAutomationDto) {
    const tenantId = this.tenantId;
    const createdBy = this.createdBy;
    const spec = this.validate(dto.spec);

    const created = await this.tenantDb.withTenant(tenantId, async (tx) => {
      await this.assertUnderLimit(tx);
      await this.assertScopeProject(tx, spec);

      const [row] = await tx
        .insert(automations)
        .values({
          tenantId,
          name: dto.name,
          spec,
          status: 'draft',
          version: 1,
          createdBy,
        })
        .returning();
      await tx.insert(automationVersions).values({
        tenantId,
        automationId: row.id,
        version: 1,
        name: row.name,
        spec,
        createdBy,
      });
      return row;
    });

    await this.publish(AUTOMATION_CREATED_TOPIC, { automationId: created.id });
    return created;
  }

  async update(id: string, dto: UpdateAutomationDto) {
    const tenantId = this.tenantId;
    const createdBy = this.createdBy;

    const updated = await this.tenantDb.withTenant(tenantId, async (tx) => {
      const current = await this.loadOne(tx, id);
      const name = dto.name ?? current.name;
      // Se a spec vem no corpo, valida a nova; senão mantém a vigente (já válida).
      const spec =
        dto.spec !== undefined ? this.validate(dto.spec) : current.spec;
      if (dto.spec !== undefined) {
        await this.assertScopeProject(tx, spec as AutomationSpec);
      }
      const nextVersion = current.version + 1;

      const [row] = await tx
        .update(automations)
        .set({ name, spec, version: nextVersion, updatedAt: new Date() })
        .where(eq(automations.id, id))
        .returning();
      await tx.insert(automationVersions).values({
        tenantId,
        automationId: id,
        version: nextVersion,
        name,
        spec,
        note: dto.note,
        createdBy,
      });
      return row;
    });

    await this.publish(AUTOMATION_UPDATED_TOPIC, {
      automationId: id,
      version: updated.version,
    });
    return updated;
  }

  async changeStatus(id: string, status: AutomationStatus) {
    const tenantId = this.tenantId;
    const updated = await this.tenantDb.withTenant(tenantId, async (tx) => {
      const current = await this.loadOne(tx, id);
      const currentStatus = current.status;
      if (currentStatus === status) {
        return current; // idempotente: sem transição, sem evento novo
      }
      if (!ALLOWED_TRANSITIONS[currentStatus].includes(status)) {
        throw new BadRequestException(
          `transicao de status invalida: ${currentStatus} -> ${status}`,
        );
      }
      // Defesa em profundidade: uma automação nunca fica ativa com spec inválida.
      if (status === 'active') {
        this.assertExecutable(this.validate(current.spec));
      }
      const [row] = await tx
        .update(automations)
        .set({ status, updatedAt: new Date() })
        .where(eq(automations.id, id))
        .returning();
      return row;
    });

    // Só anuncia se houve transição de fato.
    if (updated.status === status) {
      await this.publish(AUTOMATION_STATUS_CHANGED_TOPIC, {
        automationId: id,
        status,
      });
    }
    return updated;
  }

  async remove(id: string): Promise<void> {
    const tenantId = this.tenantId;
    await this.tenantDb.withTenant(tenantId, async (tx) => {
      const [deleted] = await tx
        .delete(automations)
        .where(eq(automations.id, id))
        .returning({ id: automations.id });
      if (!deleted) {
        throw new NotFoundException('Automacao nao encontrada');
      }
    });
    // As versões somem por ON DELETE CASCADE.
    await this.publish(AUTOMATION_DELETED_TOPIC, { automationId: id });
  }

  // Traduz o erro do validador puro para 400 com a lista de mensagens claras.
  private validate(input: unknown): AutomationSpec {
    try {
      return validateAutomationSpec(input);
    } catch (error) {
      if (error instanceof AutomationSpecError) {
        throw new BadRequestException({
          message: 'spec de automacao invalida',
          errors: error.errors,
        });
      }
      throw error;
    }
  }

  // Ativar = a partir de agora isto vai RODAR sozinho, então a spec precisa ser
  // executável, não só bem formada (F3-T5). Ex.: `cpa` exige `action_type` e
  // `level` fixados (F2-T7) — sem esta checagem a automação ficaria `active` e
  // falharia em TODA execução, e o gestor só descobriria pelo ledger de runs.
  private assertExecutable(spec: AutomationSpec): void {
    // 🔒 Ação que o executor não realiza não pode ficar ativa: a automação
    // rodaria, avaliaria certo e a ação morreria como `unsupported` na trilha.
    // `webhook` está fora do escopo da F3-T6 (efeito fora da nossa fronteira,
    // sem revisão humana desenhada para ele).
    if (!isSupportedAction(spec.action.type)) {
      throw new BadRequestException({
        message: 'spec de automacao nao e executavel',
        errors: [
          `acao "${spec.action.type}" ainda nao e suportada pelo executor (disponiveis: ${SUPPORTED_ACTION_TYPES.join(', ')})`,
        ],
      });
    }
    try {
      assertRunnable(spec);
    } catch (error) {
      if (error instanceof MetricQueryError) {
        // A MENSAGEM da camada semântica é o que ensina a corrigir a spec.
        throw new BadRequestException({
          message: 'spec de automacao nao e executavel',
          errors: [error.message],
        });
      }
      throw error;
    }
  }

  private async loadOne(tx: TenantTx, id: string) {
    const [row] = await tx
      .select()
      .from(automations)
      .where(eq(automations.id, id));
    if (!row) {
      throw new NotFoundException('Automacao nao encontrada');
    }
    return row;
  }

  private async assertUnderLimit(tx: TenantTx): Promise<void> {
    const [{ count }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(automations);
    if (count >= maxPerTenant()) {
      throw new ConflictException(
        `limite de ${maxPerTenant()} automacoes por tenant atingido`,
      );
    }
  }

  // Se o escopo aponta um projeto, ele precisa existir DENTRO do tenant (a FK do
  // spec não é do banco — spec é jsonb). Verificação de aplicação sob RLS.
  private async assertScopeProject(
    tx: TenantTx,
    spec: AutomationSpec,
  ): Promise<void> {
    const projectId = spec.scope?.projectId;
    if (!projectId) return;
    const [project] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projectId));
    if (!project) {
      throw new BadRequestException(
        'escopo: projeto nao encontrado neste workspace',
      );
    }
  }

  // Genérico: os payloads de automação (só ids + status/version) variam pouco;
  // o tenant vai no envelope (OutboundContext), nunca no payload.
  private async publish(
    topic: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const envelope = this.outboundContext.buildEventEnvelope(topic, payload);
    await this.eventBus.publish(topic, envelope);
  }
}
