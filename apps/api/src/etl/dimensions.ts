import { createHash } from 'node:crypto';

// Dimensoes de um ponto de metrica (campanha, adset, query, pais...). Chaves
// livres DE PROPOSITO: o nucleo do ETL e agnostico de fonte — Meta manda
// {campaign_id, adset_id}, GSC manda {query, page, country}, e nenhum adapter
// novo exige migration.
export type Dimensions = Record<string, string | number>;

// Forma canonica: chaves ordenadas e valores como string. Sem isto,
// {a:1,b:2} e {b:2,a:1} gerariam hashes diferentes e o mesmo ponto entraria
// duas vezes — a idempotencia iria pro lixo.
export function canonicalizeDimensions(dimensions: Dimensions): string {
  const entries = Object.entries(dimensions)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]): [string, string] => [key, String(value)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(entries);
}

// Chave de igualdade estavel das dimensoes, usada na UNIQUE de idempotencia de
// `metric_points` (jsonb nao serve como chave de igualdade estavel no indice).
export function dimensionsHash(dimensions: Dimensions): string {
  return createHash('sha256')
    .update(canonicalizeDimensions(dimensions))
    .digest('hex');
}
