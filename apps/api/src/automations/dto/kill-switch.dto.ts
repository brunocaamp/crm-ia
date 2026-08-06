import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

// Liga/desliga o kill switch do tenant (F3-T5). `reason` fica no registro para
// quem for investigar depois por que as automacoes pararam.
export class KillSwitchDto {
  @IsBoolean()
  stopped!: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
