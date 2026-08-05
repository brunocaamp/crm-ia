import { IsObject, IsString, MaxLength, MinLength } from 'class-validator';

// O DTO só garante o envelope (name + spec é objeto). A validação PROFUNDA da
// spec declarativa fica no validador puro `validateAutomationSpec` (chamado no
// serviço) — é a fronteira de segurança e onde os erros claros nascem, do mesmo
// jeito que o planQuery valida a consulta de métrica.
export class CreateAutomationDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name!: string;

  @IsObject()
  spec!: Record<string, unknown>;
}
