import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'isPublic';

// Opt-out do JwtAuthGuard global. Use apenas em rotas que devem ser acessiveis
// sem autenticacao (login/signup/refresh/logout, health).
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
