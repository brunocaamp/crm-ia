import {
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
import { AutomationLookupService } from './automation-lookup.service';
import {
  AutomationParseService,
  type AutomationParseResult,
} from './automation-parse.service';
import { AutomationRunsService } from './automation-runs.service';
import { AutomationSchedulerService } from './automation-scheduler.service';
import { AutomationsService } from './automations.service';
import { AutomationKillSwitchService } from './kill-switch.service';
import { ChangeStatusDto } from './dto/change-status.dto';
import { CreateAutomationDto } from './dto/create-automation.dto';
import { KillSwitchDto } from './dto/kill-switch.dto';
import { ParseAutomationDto } from './dto/parse-automation.dto';
import { UpdateAutomationDto } from './dto/update-automation.dto';
import type { AutomationSpec } from './spec/automation-spec';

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
  ) {}

  private get tenantId(): string {
    return this.tenantContext.getTenantId();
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
