import { IsIn } from 'class-validator';

// Só ativar/pausar entram pelo endpoint — 'draft' é o estado inicial e não se
// volta a ele por aqui. As transições permitidas (draft->active, active->paused,
// paused->active) são validadas no serviço; aqui só o vocabulário do alvo.
export class ChangeStatusDto {
  @IsIn(['active', 'paused'])
  status!: 'active' | 'paused';
}
