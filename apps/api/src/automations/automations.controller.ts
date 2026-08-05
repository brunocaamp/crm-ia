import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { Role } from '../authz/role';
import { Roles } from '../authz/roles.decorator';
import { TenantContextService } from '../context/tenant-context.service';
import {
  AutomationParseService,
  type AutomationParseResult,
} from './automation-parse.service';
import { AutomationsService } from './automations.service';
import { ChangeStatusDto } from './dto/change-status.dto';
import { CreateAutomationDto } from './dto/create-automation.dto';
import { ParseAutomationDto } from './dto/parse-automation.dto';
import { UpdateAutomationDto } from './dto/update-automation.dto';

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
  ) {}

  // Traduz uma frase em spec de automacao (F3-T4). READ-ONLY: nao cria nem
  // ativa nada — devolve a spec validada + o resumo humano (ou um pedido de
  // esclarecimento). A confirmacao e um passo seguinte do cliente (POST / +
  // status). O tenant vem SEMPRE do contexto, nunca do corpo.
  @Post('parse')
  @Roles(Role.OPERATOR)
  @HttpCode(HttpStatus.OK)
  parse(@Body() dto: ParseAutomationDto): Promise<AutomationParseResult> {
    return this.parser.parse(this.tenantContext.getTenantId(), dto.utterance);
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
}
