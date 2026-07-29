import { Type } from 'class-transformer';
import {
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

// Corpos das consultas da camada semantica (F2-T7).
//
// POST para uma LEITURA e deliberado: o filtro e um objeto aninhado, que em
// query string vira uma convencao caseira de encoding. Tem precedente na propria
// casa — o Search Console (F2-T6) e consultado assim. O `tenantId` NUNCA vem
// daqui: sai sempre do TenantContextService.
//
// A validacao semantica (metrica existe? a dimensao vale para ela? falta fixar
// `level`?) NAO mora aqui: mora no `planQuery`, que e puro e testado sem HTTP.
// O DTO cuida so de forma e tamanho.
export class MetricQueryBaseDto {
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

  // Granularidade GRAVADA a ser lida (nao o balde de saida).
  @IsOptional()
  @IsIn(['hour', 'day'])
  granularity?: 'hour' | 'day';

  @IsOptional()
  @IsString()
  @MaxLength(64)
  source?: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  accountId?: string;

  // Escopo por projeto. Sem vinculo cadastrado o resultado e VAZIO — nunca os
  // dados do tenant inteiro.
  @IsOptional()
  @IsUUID()
  projectId?: string;

  // Chaves e valores sao conferidos contra o registro no `planQuery`; aqui so
  // se garante que e um objeto (e nao um array/string que quebraria o builder).
  @IsOptional()
  @IsObject()
  filters?: Record<string, string>;
}

export class TimeseriesQueryDto extends MetricQueryBaseDto {
  @IsOptional()
  @IsIn(['day', 'week', 'month'])
  bucket?: 'day' | 'week' | 'month';
}

export class BreakdownQueryDto extends MetricQueryBaseDto {
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  dimension!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  // `asc` existe por causa da posicao media do GSC, a unica metrica em que
  // menor e melhor.
  @IsOptional()
  @IsIn(['asc', 'desc'])
  order?: 'asc' | 'desc';
}

export class PeriodDto {
  @Type(() => Date)
  @IsDate()
  from!: Date;

  @Type(() => Date)
  @IsDate()
  to!: Date;
}

export class CompareQueryDto extends MetricQueryBaseDto {
  // Ausente = janela imediatamente anterior de mesma duracao.
  @IsOptional()
  @ValidateNested()
  @Type(() => PeriodDto)
  previous?: PeriodDto;
}

// Vinculo projeto -> series (PUT substitui a lista inteira).
export class MetricSourceDto {
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  source!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(255)
  accountId!: string;
}

export class SetProjectMetricSourcesDto {
  @ValidateNested({ each: true })
  @Type(() => MetricSourceDto)
  sources!: MetricSourceDto[];
}
