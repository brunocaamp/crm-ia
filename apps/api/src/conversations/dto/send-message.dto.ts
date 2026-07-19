import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

// Sem `role`: e sempre 'user', atribuido pelo servidor (ConversationsService)
// — aceitar role do cliente abriria uma injecao de mensagem `system` forjada.
export class SendMessageDto {
  @IsString()
  @MinLength(1)
  @MaxLength(8000)
  content!: string;

  // Sobrescreve o model da conversa so para esta mensagem (nao persiste).
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  model?: string;
}
