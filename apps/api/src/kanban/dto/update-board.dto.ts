import {
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

export class UpdateBoardDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  // undefined = nao mexe; null = desfilia do projeto; uuid = move para o projeto
  // (mesma semantica de UpdateProjectDto.folderId).
  @IsOptional()
  @IsUUID()
  projectId?: string | null;
}
