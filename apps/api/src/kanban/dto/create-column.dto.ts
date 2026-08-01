import { IsString, MaxLength, MinLength } from 'class-validator';

// Coluna criada sempre no fim do board (append) — `position` e atribuido pelo
// servidor, nunca pelo cliente. Reordenar e feito pelo PATCH.
export class CreateColumnDto {
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name!: string;
}
