import { IsString, MaxLength, MinLength } from 'class-validator';

// Corpo do `POST /automations/parse` (F3-T4): a frase em linguagem natural.
// So forma e tamanho aqui — o conteudo e entrada nao-confiavel que o agente
// interpreta e a `validateAutomationSpec` (F3-T3) valida depois. O tenant nunca
// vem do corpo: sai do TenantContextService no controller.
export class ParseAutomationDto {
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  utterance!: string;
}
