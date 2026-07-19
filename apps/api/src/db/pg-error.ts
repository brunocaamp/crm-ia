// Codigos SQLSTATE do Postgres usados no mapeamento de erro -> HTTP.
export const PG_UNIQUE_VIOLATION = '23505';
export const PG_FOREIGN_KEY_VIOLATION = '23503';

// Drizzle envolve erros do driver pg (DrizzleQueryError → cause). Anda a
// cadeia de causes procurando um SQLSTATE, sem usar `any`.
export function pgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') {
      return code;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}
