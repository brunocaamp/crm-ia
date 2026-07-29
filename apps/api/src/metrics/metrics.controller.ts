import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
} from '@nestjs/common';
import { Role } from '../authz/role';
import { Roles } from '../authz/roles.decorator';
import { TenantContextService } from '../context/tenant-context.service';
import {
  BreakdownQueryDto,
  CompareQueryDto,
  MetricQueryBaseDto,
  TimeseriesQueryDto,
} from './dto/metric-query.dto';
import { MetricQueryService, type QueryOptions } from './metric-query.service';
import { ProjectScopeService } from './project-scope.service';
import { UnknownMetricError } from './registry/metric-registry';
import { MetricQueryError } from './query/metric-plan';

// Camada semantica de metricas (F2-T7). Leitura pura: `Role.USER`, e o
// `tenantId` sai SEMPRE do TenantContextService — nunca de query/body.
@Controller('metrics')
@Roles(Role.USER)
export class MetricsController {
  constructor(
    private readonly metrics: MetricQueryService,
    private readonly scopes: ProjectScopeService,
    private readonly tenantContext: TenantContextService,
  ) {}

  // O catalogo E o "Explain this metric" do lado dos dados: formula, dimensoes
  // validas, fontes que alimentam e por que uma metrica esta indisponivel.
  @Get('catalog')
  catalog() {
    return { metrics: this.metrics.catalog() };
  }

  @Get('catalog/:metric')
  explain(@Param('metric') metric: string) {
    try {
      return this.metrics.explain(metric);
    } catch (error) {
      if (error instanceof UnknownMetricError) {
        throw new NotFoundException('Metrica desconhecida');
      }
      throw error;
    }
  }

  // Shape "value" (F2-T8): so o total, sem serie/comparacao — o formato mais
  // barato para um card de KPI (uma so ida ao banco, contra as duas de
  // timeseries/breakdown/compare).
  @Post('value')
  @HttpCode(HttpStatus.OK)
  async value(@Body() dto: MetricQueryBaseDto) {
    const tenantId = this.tenantContext.getTenantId();
    const options = await this.scopeFor(tenantId, dto);
    return this.guard(() => this.metrics.value(tenantId, { ...dto }, options));
  }

  @Post('timeseries')
  @HttpCode(HttpStatus.OK)
  async timeseries(@Body() dto: TimeseriesQueryDto) {
    const tenantId = this.tenantContext.getTenantId();
    const options = await this.scopeFor(tenantId, dto);
    return this.guard(() =>
      this.metrics.timeseries(tenantId, { ...dto }, options),
    );
  }

  @Post('breakdown')
  @HttpCode(HttpStatus.OK)
  async breakdown(@Body() dto: BreakdownQueryDto) {
    const tenantId = this.tenantContext.getTenantId();
    const options = await this.scopeFor(tenantId, dto);
    return this.guard(() =>
      this.metrics.breakdown(
        tenantId,
        { ...dto, breakdown: dto.dimension },
        options,
      ),
    );
  }

  @Post('compare')
  @HttpCode(HttpStatus.OK)
  async compare(@Body() dto: CompareQueryDto) {
    const tenantId = this.tenantContext.getTenantId();
    const options = await this.scopeFor(tenantId, dto);
    return this.guard(() =>
      this.metrics.compare(tenantId, { ...dto }, dto.previous, options),
    );
  }

  // Escopo do projeto resolvido ANTES do plano. `undefined` = tenant inteiro;
  // lista vazia = projeto sem vinculo, e ai o resultado e vazio (fail-closed).
  private async scopeFor(
    tenantId: string,
    dto: MetricQueryBaseDto,
  ): Promise<QueryOptions> {
    if (!dto.projectId) {
      return {};
    }
    return { scope: await this.scopes.resolve(tenantId, dto.projectId) };
  }

  // Pedido invalido (metrica inexistente, dimensao que nao vale, `level` sem
  // fixar) e erro do chamador: 400 com o motivo, nunca 500.
  private async guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof MetricQueryError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }
}
