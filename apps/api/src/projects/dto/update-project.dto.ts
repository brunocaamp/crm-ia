import {
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

export class UpdateProjectDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  // undefined = nao mexe na pasta; null = remove da pasta atual; uuid = move
  // para a pasta indicada (mesma semantica de UpdateFolderDto.parentId).
  @IsOptional()
  @IsUUID()
  folderId?: string | null;
}
