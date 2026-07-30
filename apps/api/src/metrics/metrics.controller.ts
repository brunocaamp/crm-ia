import {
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
import { MetricQueryService } from './metric-query.service';
import { MetricRequestService } from './metric-request.service';
import { UnknownMetricError } from './registry/metric-registry';

// Camada semantica de metricas (F2-T7). Leitura pura: `Role.USER`, e o
// `tenantId` sai SEMPRE do TenantContextService — nunca de query/body.
//
// O irmao deste controller e o InternalMetricsController (F2-T10), que serve o
// server MCP de metricas com auth server-to-server. Os dois compartilham o
// MetricRequestService justamente para nao existir um segundo caminho ate o
// numero.
@Controller('metrics')
@Roles(Role.USER)
export class MetricsController {
  constructor(
    private readonly metrics: MetricQueryService,
    private readonly requests: MetricRequestService,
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
    const options = await this.requests.scopeFor(tenantId, dto);
    return this.requests.run(() =>
      this.metrics.value(tenantId, { ...dto }, options),
    );
  }

  @Post('timeseries')
  @HttpCode(HttpStatus.OK)
  async timeseries(@Body() dto: TimeseriesQueryDto) {
    const tenantId = this.tenantContext.getTenantId();
    const options = await this.requests.scopeFor(tenantId, dto);
    return this.requests.run(() =>
      this.metrics.timeseries(tenantId, { ...dto }, options),
    );
  }

  @Post('breakdown')
  @HttpCode(HttpStatus.OK)
  async breakdown(@Body() dto: BreakdownQueryDto) {
    const tenantId = this.tenantContext.getTenantId();
    const options = await this.requests.scopeFor(tenantId, dto);
    return this.requests.run(() =>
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
    const options = await this.requests.scopeFor(tenantId, dto);
    return this.requests.run(() =>
      this.metrics.compare(tenantId, { ...dto }, dto.previous, options),
    );
  }
}
