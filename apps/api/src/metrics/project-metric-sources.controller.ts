import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Put,
} from '@nestjs/common';
import { Role } from '../authz/role';
import { Roles } from '../authz/roles.decorator';
import { TenantContextService } from '../context/tenant-context.service';
import { SetProjectMetricSourcesDto } from './dto/metric-query.dto';
import { ProjectScopeService } from './project-scope.service';

// Vinculo projeto -> series de metricas (F2-T7). Mesma forma de rota da
// memoria por projeto (F1-T3): `/projects/:projectId/...`.
//
// RBAC espelha a matriz de `projects`: ler e `user`, mudar o escopo e `manager`
// (muda o que todo dashboard do projeto vai mostrar).
@Controller('projects/:projectId/metric-sources')
export class ProjectMetricSourcesController {
  constructor(
    private readonly scopes: ProjectScopeService,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Get()
  @Roles(Role.USER)
  async list(@Param('projectId', ParseUUIDPipe) projectId: string) {
    const sources = await this.scopes.list(
      this.tenantContext.getTenantId(),
      projectId,
    );
    return {
      sources: sources.map((row) => ({
        source: row.source,
        accountId: row.accountId,
      })),
    };
  }

  // PUT substitui a lista inteira (semantica de PUT, nao de POST).
  @Put()
  @Roles(Role.MANAGER)
  async replace(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body() dto: SetProjectMetricSourcesDto,
  ) {
    const rows = await this.scopes.replace(
      this.tenantContext.getTenantId(),
      projectId,
      dto.sources,
    );
    return {
      sources: rows.map((row) => ({
        source: row.source,
        accountId: row.accountId,
      })),
    };
  }

  @Delete()
  @Roles(Role.MANAGER)
  @HttpCode(HttpStatus.OK)
  clear(@Param('projectId', ParseUUIDPipe) projectId: string) {
    return this.scopes.clear(this.tenantContext.getTenantId(), projectId);
  }
}
