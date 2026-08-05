import {
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';

// Edição da definição: name e/ou spec. Toda edição gera uma nova VERSÃO
// (snapshot de name+spec) — o serviço monta a versão a partir da linha vigente
// quando um dos campos é omitido. `note` acompanha a versão como observação.
export class UpdateAutomationDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @IsObject()
  spec?: Record<string, unknown>;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
