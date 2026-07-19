import {
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

export class CreateProjectDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  // Pasta que organiza o projeto (F1-T2). Omitido = sem pasta.
  @IsOptional()
  @IsUUID()
  folderId?: string;
}
