// Nomes e TTLs dos cookies de sessao. Modulo sem dependencias (nem server-only)
// para ser compartilhado entre o proxy (Edge/Node) e o session.ts (server-only).

export const ACCESS_COOKIE = 'crmia_access';
export const REFRESH_COOKIE = 'crmia_refresh';

// Access cookie expira junto com o TTL do access token da API (default 900s).
// Alinhar os dois evita cookie "orfao" valido apontando pra token expirado —
// quando o token morre, o cookie some e o proxy trata como nao-autenticado
// (sem loop de redirect login<->shell).
export const ACCESS_COOKIE_MAX_AGE = 60 * 15;
export const REFRESH_COOKIE_MAX_AGE = 60 * 60 * 24 * 30;
