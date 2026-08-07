import { Type } from 'class-transformer';
import { IsInt, IsObject, IsOptional, Min } from 'class-validator';

// O DTO só garante a FORMA grosseira (padrão da F3-T3): a validação de verdade
// da spec é o validador puro `validateAutomationSpec`, que acumula todos os
// erros e faz cross-check com o registro de métricas. Espelhar as regras aqui
// criaria duas fontes divergentes.
export class PreviewAutomationDto {
  @IsObject()
  spec!: Record<string, unknown>;

  /** Janela histórica a simular. O teto real é `AUTOMATION_PREVIEW_MAX_DAYS`. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  days?: number;
}

/** Preview de automação já salva: a spec vem do banco, só a janela é do corpo. */
export class PreviewSavedAutomationDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  days?: number;
}
