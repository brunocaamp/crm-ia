import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
} from '@nestjs/common';
import { Role } from '../authz/role';
import { Roles } from '../authz/roles.decorator';
import { TenantContextService } from '../context/tenant-context.service';
import { DashboardQueryDto } from './dto/dashboard-query.dto';
import {
  DashboardQueryError,
  DashboardQueryService,
} from './dashboard-query.service';

// API de dashboards (F2-T8): 1 chamada HTTP -> N paineis da camada semantica
// (F2-T7), cache incluido. Leitura pura: Role.USER, tenantId SEMPRE do
// TenantContextService — nunca de query/body (mesma regra da F2-T7).
@Controller('dashboards')
@Roles(Role.USER)
export class DashboardsController {
  constructor(
    private readonly dashboards: DashboardQueryService,
    private readonly tenantContext: TenantContextService,
  ) {}

  @Post('query')
  @HttpCode(HttpStatus.OK)
  async query(@Body() dto: DashboardQueryDto) {
    const tenantId = this.tenantContext.getTenantId();
    try {
      const results = await this.dashboards.run(tenantId, dto.panels);
      return { results };
    } catch (error) {
      if (error instanceof DashboardQueryError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }
}
