import { Type } from 'class-transformer';
import {
  IsDate,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

// Corpo do enfileiramento manual (F2-T2). O `tenantId` NUNCA vem daqui — ele
// sai do TenantContextService no controller. A existencia da `source` no
// registry e checada no controller (400 se desconhecida).
export class EnqueueJobDto {
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  source!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(255)
  accountId!: string;

  @Type(() => Date)
  @IsDate()
  windowStart!: Date;

  @Type(() => Date)
  @IsDate()
  windowEnd!: Date;

  @IsIn(['hour', 'day'])
  granularity!: 'hour' | 'day';
}

// Filtro da leitura minima de metricas. A API rica de dashboards e card
// seguinte — aqui e so o suficiente para conferir a ingestao.
export class QueryMetricsDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  source?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  metric?: string;

  @IsOptional()
  @Type(() => Date)
  @IsDate()
  from?: Date;

  @IsOptional()
  @Type(() => Date)
  @IsDate()
  to?: Date;

  // Sem @IsInt/@Min/@Max um `?limit=abc` vira NaN e chega como `LIMIT NaN` no
  // Postgres (500). Validar aqui e o que transforma isso em 400.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  limit?: number;
}
