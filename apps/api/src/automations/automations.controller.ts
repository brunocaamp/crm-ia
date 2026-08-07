import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { Role } from '../authz/role';
import { Roles } from '../authz/roles.decorator';
import { TenantContextService } from '../context/tenant-context.service';
import { ActionPolicyService } from './action-policy.service';
import { AutomationActionExecutor } from './automation-action.executor';
import {
  AutomationActionsService,
  type AutomationActionStatus,
} from './automation-actions.service';
import { AutomationLookupService } from './automation-lookup.service';
import {
  AutomationParseService,
  type AutomationParseResult,
} from './automation-parse.service';
import {
  AutomationPreviewService,
  type AutomationPreview,
} from './automation-preview.service';
import { AutomationRunsService } from './automation-runs.service';
import { AutomationSchedulerService } from './automation-scheduler.service';
import { AutomationsService } from './automations.service';
import { AutomationKillSwitchService } from './kill-switch.service';
import { RejectActionDto, SetActionPolicyDto } from './dto/action-policy.dto';
import { ChangeStatusDto } from './dto/change-status.dto';
import { CreateAutomationDto } from './dto/create-automation.dto';
import { KillSwitchDto } from './dto/kill-switch.dto';
import { ParseAutomationDto } from './dto/parse-automation.dto';
import {
  PreviewAutomationDto,
  PreviewSavedAutomationDto,
} from './dto/preview-automation.dto';
import { UpdateAutomationDto } from './dto/update-automation.dto';
import type {
  AutomationActionType,
  AutomationSpec,
} from './spec/automation-spec';

const ACTION_STATUSES = [
  'pending',
  'suggested',
  'executed',
  'rejected',
  'failed',
  'unsupported',
] as const satisfies readonly AutomationActionStatus[];

// Filtro de query passa por allowlist: um valor fora do enum viraria erro do
// Postgres (500) em vez de 400 — o cliente errou, não o servidor.
function parseActionStatus(
  status?: string,
): AutomationActionStatus | undefined {
  if (status === undefined) {
    return undefined;
  }
  const found = ACTION_STATUSES.find((allowed) => allowed === status);
  if (!found) {
    throw new BadRequestException(
      `status invalido: use um de ${ACTION_STATUSES.join(', ')}`,
    );
  }
  return found;
}

// Módulo de automações é operator+ (ver NAV_ITEMS do front). Matriz:
// list/get/create/editar(nova versão) = Operador; ATIVAR/PAUSAR = Gestor (é o
// portão para ação autônoma futura — separação de deveres, alinhado ao alerta do
// CLAUDE.md sobre efeito colateral); apagar = Admin.
@Controller('automations')
export class AutomationsController {
  constructor(
    private readonly automations: AutomationsService,
    private readonly parser: AutomationParseService,
    private readonly tenantContext: TenantContextService,
    private readonly runs: AutomationRunsService,
    private readonly scheduler: AutomationSchedulerService,
    private readonly lookup: AutomationLookupService,
    private readonly killSwitch: AutomationKillSwitchService,
    private readonly actions: AutomationActionsService,
    private readonly actionPolicies: ActionPolicyService,
    private readonly actionExecutor: AutomationActionExecutor,
    private readonly previews: AutomationPreviewService,
  ) {}

  private get tenantId(): string {
    return this.tenantContext.getTenantId();
  }

  // Quem está decidindo. O papel vem do TOKEN (re-resolvido no refresh, F0-T4),
  // nunca do corpo — a checagem fina de HITL é feita contra ele.
  private get approver(): { userId: string; role: Role } {
    const principal = this.tenantContext.getPrincipal();
    if (!principal) {
      throw new Error('Sem contexto de tenant na request corrente');
    }
    return { userId: principal.userId, role: principal.role };
  }

  // Traduz uma frase em spec de automacao (F3-T4). READ-ONLY: nao cria nem
  // ativa nada — devolve a spec validada + o resumo humano (ou um pedido de
  // esclarecimento). A confirmacao e um passo seguinte do cliente (POST / +
  // status). O tenant vem SEMPRE do contexto, nunca do corpo.
  @Post('parse')
  @Roles(Role.OPERATOR)
  @HttpCode(HttpStatus.OK)
  parse(@Body() dto: ParseAutomationDto): Promise<AutomationParseResult> {
    return this.parser.parse(this.tenantId, dto.utterance);
  }

  /**
   * 🔒 Sandbox (F3-T7): o que esta spec TERIA feito na janela histórica.
   *
   * READ-ONLY de verdade — não cria, não ativa, não grava nem o próprio
   * histórico, e o sink do dry-run não tem como produzir efeito colateral
   * (`PreviewActionSink`). É o passo entre traduzir e confirmar, para uma spec
   * que ainda não existe no banco. POST porque o corpo é a spec (mesmo
   * precedente de `/metrics/*`); o tenant vem do contexto, nunca do corpo.
   */
  @Post('preview')
  @Roles(Role.OPERATOR)
  @HttpCode(HttpStatus.OK)
  preview(@Body() dto: PreviewAutomationDto): Promise<AutomationPreview> {
    return this.previews.preview(this.tenantId, {
      spec: dto.spec,
      days: dto.days,
    });
  }

  // --- Kill switch (F3-T5) -------------------------------------------------
  // Declarado ANTES de `:id` (o Nest resolve por ordem). Ler é Operador (quem
  // opera precisa saber por que nada rodou); LIGAR/DESLIGAR é Admin — parar as
  // automações do workspace inteiro é decisão de dono, não de operação.

  @Get('kill-switch')
  @Roles(Role.OPERATOR)
  getKillSwitch() {
    return this.killSwitch.describe(this.tenantId);
  }

  @Put('kill-switch')
  @Roles(Role.ADMIN)
  setKillSwitch(@Body() dto: KillSwitchDto) {
    return this.killSwitch.set(
      this.tenantId,
      dto.stopped,
      dto.reason ?? null,
      this.tenantContext.getPrincipal()?.userId ?? null,
    );
  }

  // Ledger de execuções do tenant inteiro (o de uma automação fica em
  // `:id/runs`). É onde um guardrail que disparou fica visível.
  @Get('runs')
  @Roles(Role.OPERATOR)
  listAllRuns(@Query('limit') limit?: string) {
    return this.runs.list(this.tenantId, undefined, Number(limit) || 50);
  }

  // --- Ações + HITL (F3-T6) ------------------------------------------------
  // Declarados ANTES de `:id` (o Nest resolve por ordem de declaração).

  /**
   * Fila de aprovação e TRILHA DE AUDITORIA (a mesma lista): toda ação que a
   * automação quis fazer, executada ou não, com quem decidiu e o que saiu.
   */
  @Get('actions')
  @Roles(Role.OPERATOR)
  listActions(
    @Query('status') status?: string,
    @Query('automationId') automationId?: string,
    @Query('limit') limit?: string,
  ) {
    return this.actions.list(
      this.tenantId,
      { status: parseActionStatus(status), automationId },
      Number(limit) || 50,
    );
  }

  @Get('actions/:id')
  @Roles(Role.OPERATOR)
  findAction(@Param('id', ParseUUIDPipe) id: string) {
    return this.actions.findOne(this.tenantId, id);
  }

  /**
   * 🔒 O clique que autoriza o efeito colateral. O `@Roles(OPERATOR)` é só o
   * piso grosso: a checagem que vale é feita em runtime contra a política
   * (papel mínimo por tipo de ação, com o piso de risco) — por isso um Operador
   * pode aprovar um `notify` e receber 403 numa ação que exige Gestor.
   */
  @Post('actions/:id/approve')
  @Roles(Role.OPERATOR)
  @HttpCode(HttpStatus.OK)
  approveAction(@Param('id', ParseUUIDPipe) id: string) {
    return this.actionExecutor.approve(this.tenantId, id, this.approver);
  }

  @Post('actions/:id/reject')
  @Roles(Role.OPERATOR)
  @HttpCode(HttpStatus.OK)
  rejectAction(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RejectActionDto,
  ) {
    return this.actionExecutor.reject(
      this.tenantId,
      id,
      this.approver,
      dto.reason,
    );
  }

  // Política efetiva de HITL por tipo de ação (inclusive o default de quem
  // nunca configurou). Ler é Operador; MUDAR é Admin — conceder autonomia a
  // uma ação é decisão de dono do workspace.
  @Get('action-policies')
  @Roles(Role.OPERATOR)
  listActionPolicies() {
    return this.actionPolicies.listEffective(this.tenantId);
  }

  @Put('action-policies/:actionType')
  @Roles(Role.ADMIN)
  setActionPolicy(
    @Param('actionType') actionType: string,
    @Body() dto: SetActionPolicyDto,
  ) {
    return this.actionPolicies.set(
      this.tenantId,
      actionType as AutomationActionType,
      dto,
      this.approver.userId,
    );
  }

  @Get()
  @Roles(Role.OPERATOR)
  list() {
    return this.automations.list();
  }

  @Get(':id')
  @Roles(Role.OPERATOR)
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.automations.findOne(id);
  }

  @Get(':id/versions')
  @Roles(Role.OPERATOR)
  listVersions(@Param('id', ParseUUIDPipe) id: string) {
    return this.automations.listVersions(id);
  }

  @Get(':id/versions/:version')
  @Roles(Role.OPERATOR)
  getVersion(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('version', ParseIntPipe) version: number,
  ) {
    return this.automations.getVersion(id, version);
  }

  @Post()
  @Roles(Role.OPERATOR)
  create(@Body() dto: CreateAutomationDto) {
    return this.automations.create(dto);
  }

  @Patch(':id')
  @Roles(Role.OPERATOR)
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAutomationDto,
  ) {
    return this.automations.update(id, dto);
  }

  // Ativar/pausar é o gate privilegiado (Gestor): ativa a automação para rodar.
  @Post(':id/status')
  @Roles(Role.MANAGER)
  @HttpCode(HttpStatus.OK)
  changeStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChangeStatusDto,
  ) {
    return this.automations.changeStatus(id, dto.status);
  }

  @Delete(':id')
  @Roles(Role.ADMIN)
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.automations.remove(id);
  }

  // --- Execução (F3-T5) ----------------------------------------------------

  @Get(':id/runs')
  @Roles(Role.OPERATOR)
  async listRuns(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('limit') limit?: string,
  ) {
    await this.automations.findOne(id); // 404 se não é do tenant
    return this.runs.list(this.tenantId, id, Number(limit) || 50);
  }

  /**
   * 🔒 Sandbox de uma automação SALVA — o caso literal do card: ver o que ela
   * teria feito antes de ativá-la. Mesmo Operador do preview de spec: olhar não
   * é autorizar, e quem compõe precisa poder conferir antes de pedir ativação
   * a um gestor. Rascunho e pausada também podem ser pré-visualizados (é
   * justamente quando isso serve).
   */
  @Post(':id/preview')
  @Roles(Role.OPERATOR)
  @HttpCode(HttpStatus.OK)
  async previewSaved(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PreviewSavedAutomationDto,
  ): Promise<AutomationPreview> {
    const tenantId = this.tenantId;
    const automation = await this.lookup.find(tenantId, id);
    if (!automation) {
      throw new NotFoundException('Automacao nao encontrada');
    }
    return this.previews.preview(tenantId, {
      spec: automation.spec,
      days: dto.days,
      automationId: automation.id,
    });
  }

  /**
   * Disparo manual. ENFILEIRA — nunca executa no request (regra inviolável nº1);
   * a resposta é o run, e o worker o processa.
   *
   * Gestor, o mesmo papel que ativa: rodar sob demanda dispara a ação de
   * verdade. E só automação ATIVA pode ser disparada — a ativação continua
   * sendo o único portão para ação autônoma (F3-T3/F3-T4), então um rascunho
   * não vira execução por um atalho.
   */
  @Post(':id/run')
  @Roles(Role.MANAGER)
  @HttpCode(HttpStatus.ACCEPTED)
  async runNow(@Param('id', ParseUUIDPipe) id: string) {
    const tenantId = this.tenantId;
    const automation = await this.lookup.find(tenantId, id);
    if (!automation) {
      throw new NotFoundException('Automacao nao encontrada');
    }
    if (automation.status !== 'active') {
      throw new ConflictException(
        `automacao ${automation.status}: ative antes de executar`,
      );
    }
    const now = new Date();
    const result = await this.scheduler.enqueueAndPublish(tenantId, {
      automationId: automation.id,
      automationVersion: automation.version,
      spec: automation.spec as AutomationSpec,
      triggerKind: 'manual',
      dedupeKey: `manual:${now.toISOString()}`,
      scheduledAt: now,
    });
    return {
      runId: result.run.id,
      status: result.run.status,
      queued: result.published,
      reason: result.reason ?? null,
    };
  }
}
