import { NextResponse, type NextRequest } from 'next/server';

import { ACCESS_COOKIE } from './lib/auth-cookies';

// Next 16: o antigo middleware virou "proxy". Faz o check OTIMISTA de auth
// (so presenca do cookie de access — sem validar o token, sem tocar o banco,
// porque roda em toda navegacao/prefetch). A validacao autoritativa fica no
// DAL (verifySession -> /auth/me). Fonte de verdade de permissao: o backend.

const PUBLIC_PATHS = ['/login'];

function isPublic(pathname: string): boolean {
  return PUBLIC_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

export default function proxy(req: NextRequest): NextResponse {
  const { pathname } = req.nextUrl;
  const hasSession = Boolean(req.cookies.get(ACCESS_COOKIE)?.value);
  const publicRoute = isPublic(pathname);

  if (!hasSession && !publicRoute) {
    const url = req.nextUrl.clone();
    url.pathname = '/login';
    return NextResponse.redirect(url);
  }

  if (hasSession && publicRoute) {
    const url = req.nextUrl.clone();
    url.pathname = '/';
    return NextResponse.redirect(url);
  }

  return NextResponse.next();
}

// Roda em tudo que nao seja asset estatico do Next / rotas de API.
export const config = {
  matcher: ['/((?!api|_next/static|_next/image|favicon.ico|.*\\.svg$).*)'],
};
