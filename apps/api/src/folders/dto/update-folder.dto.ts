import {
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

export class UpdateFolderDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name?: string;

  // undefined = nao mexe no pai; null = move para a raiz (sem pasta pai);
  // uuid = move para o pai indicado. @IsOptional trata null como "pular
  // validacao de UUID", preservando o `null` explicito no DTO (nao remove a
  // chave) — e assim que o service diferencia "nao veio no body" de "veio null".
  @IsOptional()
  @IsUUID()
  parentId?: string | null;
}
