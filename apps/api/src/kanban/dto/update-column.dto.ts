import {
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class UpdateColumnDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name?: string;

  // Nova posicao 0-based dentro do board. O servico faz o clamp em [0, n] e
  // reindexa as colunas contiguamente (ver ColumnsService.update).
  @IsOptional()
  @IsInt()
  @Min(0)
  position?: number;
}
