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

export type CardPriority = (typeof cardPriorityEnum.enumValues)[number];

// Card criado sempre no fim da coluna (append) — `position` e do servidor.
export class CreateCardDto {
  @IsUUID()
  columnId!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(500)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  description?: string;

  // Responsavel pela tarefa. Deve ser um usuario do tenant (checado no service).
  @IsOptional()
  @IsUUID()
  assigneeId?: string;

  // Prazo em ISO 8601.
  @IsOptional()
  @IsISO8601()
  dueDate?: string;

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
