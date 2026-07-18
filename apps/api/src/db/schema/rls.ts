import { sql, type SQL } from 'drizzle-orm';

// Expressao canonica do tenant atual, usada por TODAS as politicas RLS.
// - current_setting(..., true): missing_ok — sem GUC setado retorna NULL em vez de erro.
// - NULLIF(..., ''): set_config so aceita string; contexto "limpo" vira NULL.
// Resultado: sem contexto de tenant, toda politica avalia NULL → zero linhas (fail-closed).
export const currentTenantId: SQL = sql.raw(
  `NULLIF(current_setting('app.current_tenant', true), '')::uuid`,
);
