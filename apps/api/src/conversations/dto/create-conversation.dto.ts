import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class CreateConversationDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title?: string;

  // Tier ("fast"/"balanced"/"deep"), "provider/model" ou modelo do registry —
  // mesmo vocabulario do AI Gateway (F1-T1). Nao validamos qual modelo existe
  // aqui: single source of truth fica em services/ai/gateway/routing.py: um
  // modelo invalido so falha (404 model_not_found) na hora de enviar mensagem.
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  model?: string;
}
