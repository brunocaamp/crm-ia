import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';
import { cardPriorityEnum } from '../../db/schema';
import type { CardPriority } from './create-card.dto';

// Atualiza campos do card. Mover entre colunas/posicoes NAO passa por aqui — e
// o endpoint dedicado /move (persiste ordem + emite kanban.card.moved).
// Campos nullable seguem a convencao de UpdateProjectDto: undefined = nao mexe;
// null = limpa (desassocia responsavel, remove prazo, esvazia descricao).
export class UpdateCardDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  description?: string | null;

  @IsOptional()
  @IsUUID()
  assigneeId?: string | null;

  @IsOptional()
  @IsISO8601()
  dueDate?: string | null;

  @IsOptional()
  @IsIn(cardPriorityEnum.enumValues)
  priority?: CardPriority;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(50, { each: true })
  labels?: string[];
}
