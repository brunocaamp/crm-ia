import { IsIn, IsOptional, IsString } from 'class-validator';
import { Role } from '../../authz/role';
import { HITL_LEVELS } from '../runtime/action-policy';

// Configuracao de HITL de UM tipo de acao (F3-T6). O DTO so garante a FORMA;
// a regra de risco (alto risco nunca autonomo, piso de aprovador) mora no
// validador puro `validateActionPolicy` — mesma divisao de trabalho da spec de
// automacao (F3-T3).
export class SetActionPolicyDto {
  @IsIn(HITL_LEVELS)
  level!: string;

  @IsOptional()
  @IsString()
  @IsIn(Object.values(Role))
  minApproverRole?: string;
}

export class RejectActionDto {
  @IsOptional()
  @IsString()
  reason?: string;
}
