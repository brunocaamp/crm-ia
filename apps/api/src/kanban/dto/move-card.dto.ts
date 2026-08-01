import { IsInt, IsUUID, Min } from 'class-validator';

// Move um card para uma coluna (a mesma ou outra) numa posicao 0-based. O
// servico faz o clamp em [0, n] e reindexa as colunas afetadas. A coluna alvo e
// validada como pertencente ao mesmo board (checado no service).
export class MoveCardDto {
  @IsUUID()
  columnId!: string;

  @IsInt()
  @Min(0)
  position!: number;
}
