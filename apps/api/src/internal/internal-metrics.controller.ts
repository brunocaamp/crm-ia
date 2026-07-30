import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Public } from '../authz/public.decorator';
import { TenantContextService } from '../context/tenant-context.service';
import {
  BreakdownQueryDto,
  CompareQueryDto,
  TimeseriesQueryDto,
} from '../metrics/dto/metric-query.dto';
import { MetricQueryService } from '../metrics/metric-query.service';
import { MetricRequestService } from '../metrics/metric-request.service';
import { UnknownMetricError } from '../metrics/registry/metric-registry';
import { InternalServiceGuard } from './internal-service.guard';

// Server-to-server (F2-T10): o server MCP de metricas (services/ai) le a camada
// semantica (F2-T7) sem JWT de usuario, para que um agente possa investigar
// numeros. Mesma fronteira do /internal/crm da F1-T6: @Public pula o
// JwtAuthGuard global e o InternalServiceGuard e a auth real (token de servico
// + X-Tenant-Id, que vira o contexto de tenant e, dai, a RLS).
//
// 🔒 SO LEITURA, e isso e estrutural: as unicas dependencias sao o
// MetricQueryService (que nao tem um metodo de escrita) e o MetricRequestService
// (escopo + traducao de erro). Os endpoints de MUTACAO de vinculo
// projeto->fonte (PUT/DELETE de /projects/:id/metric-sources) continuam so no
// controller com JWT, exigindo `manager` — nao existe rota deles aqui.
//
// POST para leitura segue a convencao da F2-T7 (filtro e objeto aninhado).
@Controller('internal/metrics')
@Public()
@UseGuards(InternalServiceGuard)
export class InternalMetricsController {
  constructor(
    private readonly metrics: MetricQueryService,
    private readonly requests: MetricRequestService,
    private readonly tenantContext: TenantContextService,
  ) {}

  // O catalogo e a base do "Explain this metric": formula, dimensoes validas,
  // fontes que alimentam e por que uma metrica esta indisponivel.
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
