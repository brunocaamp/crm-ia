import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsDate,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { PeriodDto } from '../../metrics/dto/metric-query.dto';

// Um pedido de metrica dentro do lote (F2-T8). Os campos espelham os DTOs de
// /metrics/* (mesma forma, mesma validacao) — a diferenca e o `id` (chave de
// correlacao da UI, nunca entra no cache) e o `shape`, que escolhe qual
// metodo do MetricQueryService o painel chama.
//
// Validacao SEMANTICA (breakdown exige `dimension`, metrica existe, etc.) NAO
// mora aqui — mora no DashboardQueryService/planQuery, igual ao
// metric-query.dto.ts. Aqui e so forma e tamanho.
export const PANEL_SHAPES = [
  'value',
  'timeseries',
  'breakdown',
  'compare',
] as const;
export type PanelShape = (typeof PANEL_SHAPES)[number];

export class DashboardPanelDto {
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  id!: string;

  @IsIn(PANEL_SHAPES)
  shape!: PanelShape;

  @IsString()
  @MinLength(1)
  @MaxLength(64)
  metric!: string;

  @Type(() => Date)
  @IsDate()
  from!: Date;

  @Type(() => Date)
  @IsDate()
  to!: Date;

  @IsOptional()
  @IsIn(['hour', 'day'])
  granularity?: 'hour' | 'day';

  // So usado quando shape === 'timeseries'.
  @IsOptional()
  @IsIn(['day', 'week', 'month'])
  bucket?: 'day' | 'week' | 'month';

  @IsOptional()
  @IsString()
  @MaxLength(64)
  source?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  accountId?: string;

  // Escopo por projeto. Sem vinculo cadastrado o resultado e VAZIO — nunca os
  // dados do tenant inteiro (mesma regra da F2-T7).
  @IsOptional()
  @IsUUID()
  projectId?: string;

  @IsOptional()
  @IsObject()
  filters?: Record<string, string>;

  // So usado (e exigido pelo servico) quando shape === 'breakdown'.
  @IsOptional()
  @IsString()
  @MaxLength(64)
  dimension?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @IsOptional()
  @IsIn(['asc', 'desc'])
  order?: 'asc' | 'desc';

  // So usado quando shape === 'compare'. Ausente = janela imediatamente
  // anterior de mesma duracao (derivado pelo MetricQueryService).
  @IsOptional()
  @ValidateNested()
  @Type(() => PeriodDto)
  previous?: PeriodDto;
}

// O teto de painéis (DASHBOARD_MAX_PANELS) NÃO mora aqui: é configurável por
// env e o DashboardQueryService o aplica em runtime (DashboardQueryError →
// 400). Um `@ArrayMaxSize` fixo no DTO travaria a config no valor de build.
export class DashboardQueryDto {
  @ValidateNested({ each: true })
  @Type(() => DashboardPanelDto)
  @ArrayMinSize(1)
  panels!: DashboardPanelDto[];
}
