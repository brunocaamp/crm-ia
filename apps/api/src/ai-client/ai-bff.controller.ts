import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
} from '@nestjs/common';
import { Role } from '../authz/role';
import { Roles } from '../authz/roles.decorator';
import { TenantContextService } from '../context/tenant-context.service';
import { ProjectScopeService } from '../metrics/project-scope.service';
import { AiClientService, type ExplainMetricResult } from './ai-client.service';
import { ExplainMetricDto } from './dto/explain-metric.dto';

// Proxy read-only do BFF (F1-T7) para o servico de IA: da ao frontend a lista
// de modelos e o estado dos servers MCP SEM o browser falar direto com o
// services/ai (regra: frontend so fala com o BFF). Auth global (JwtAuthGuard) +
// Role.USER: qualquer membro autenticado do tenant le. O tenant vem SEMPRE do
// contexto (TenantContextService) — nunca de query/body.
@Controller('ai')
@Roles(Role.USER)
export class AiBffController {
  constructor(
    private readonly aiClient: AiClientService,
    private readonly tenantContext: TenantContextService,
    private readonly scopes: ProjectScopeService,
  ) {}

  @Get('models')
  listModels() {
    return this.aiClient.listModels();
  }

  @Get('mcp/servers')
  listMcpServers() {
    return this.aiClient.listMcpServers(this.tenantContext.getTenantId());
  }

  // "Explicar este numero" (F2-T12): roda o agente `explain_metric` para o
  // recorte de UM painel do dashboard. POST porque e um comando (gasta um run),
  // e o corpo carrega objeto aninhado (`filters`) — mesmo precedente da F2-T7.
  //
  // Antes de gastar o run, o projeto e resolvido pelo MESMO servico que a
  // camada semantica usa: `resolve` faz o `assertProject` DENTRO do tenant
  // (projeto de outro tenant vira 404 aqui, nao uma investigacao confusa) e
  // devolve os vinculos. Sem vinculo, a F2-T7 responderia vazio (fail-closed) e
  // o agente pagaria tokens para explicar nada — melhor recusar na porta.
  @Post('explain-metric')
  @HttpCode(HttpStatus.OK)
  async explainMetric(
    @Body() dto: ExplainMetricDto,
  ): Promise<ExplainMetricResult> {
    const tenantId = this.tenantContext.getTenantId();
    const scope = await this.scopes.resolve(tenantId, dto.projectId);
    if (scope.length === 0) {
      throw new BadRequestException(
        'Projeto sem fontes de dados vinculadas: nao ha numero para explicar.',
      );
    }
    return this.aiClient.explainMetric(tenantId, dto);
  }
}
