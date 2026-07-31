import { Type } from 'class-transformer';
import {
  IsDate,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

// Corpo do `POST /ai/explain-metric` (F2-T12): o recorte do PAINEL que o
// usuario clicou, nao um formulario livre. Espelha os campos que a consulta da
// camada semantica (F2-T7) usou para produzir aquele numero — se os dois
// pudessem divergir, o agente explicaria um numero que nao esta na tela.
//
// O `tenantId` NUNCA vem daqui: sai sempre do TenantContextService (padrao da
// F1-T7). O DTO cuida so de forma e tamanho; o que a metrica aceita como
// dimensao e problema do `planQuery` (via as tools do agente).
export class ExplainMetricDto {
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  metric!: string;

  @Type(() => Date)
  @IsDate()
  from!: Date;

  @Type(() => Date)
  @IsDate()
  to!: Date;

  @IsString()
  @MinLength(1)
  @MaxLength(64)
  source!: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  accountId?: string;

  // Obrigatorio, ao contrario das consultas da F2-T7: sem projeto a pergunta
  // seria sobre o tenant inteiro, e uma explicacao de escopo indefinido custa
  // um run e nao responde nada. A tela sempre tem um projeto selecionado.
  @IsUUID()
  projectId!: string;

  // Dimensoes fixadas do numero (ex.: `{ level: 'account' }`). O agente pode
  // TROCAR uma chave durante a investigacao (merge do ScopedAgentInput na
  // F2-T11) — o que chega aqui e o ponto de partida.
  @IsOptional()
  @IsObject()
  filters?: Record<string, string>;

  // Alegacao de quem clicou: o valor que estava na tela. O agente confere com
  // `compare_periods` e transforma divergencia em ressalva (F2-T11).
  @IsOptional()
  @IsNumber()
  currentValue?: number;

  @IsOptional()
  @IsNumber()
  previousValue?: number;
}
