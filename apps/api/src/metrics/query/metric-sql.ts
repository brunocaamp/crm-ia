import { sql, type SQL } from 'drizzle-orm';
import type { PlannedComponent, QueryPlan } from './metric-plan';

// Tradutor plano -> SQL (F2-T7). ESTE e o unico lugar do projeto onde uma
// metrica vira numero: serie temporal, breakdown e comparacao de periodos
// chamam a mesma funcao com formas diferentes de agrupamento. E o que torna
// "a mesma metrica pelo mesmo caminho" uma propriedade estrutural, e nao uma
// coincidencia que os testes precisam vigiar.
//
// 🔒 Nada aqui concatena entrada de usuario: nome de metrica e chave de
// dimensao ja passaram pela allowlist do registro (metric-plan) e ainda assim
// viajam como bind param; apelidos de coluna sao gerados por nos (`m0`, `m1`);
// as unicas escolhas estruturais (coluna de breakdown, tipo de agregacao) saem
// de conjuntos fechados via `switch`.

export type QueryShape = 'timeseries' | 'breakdown' | 'total';

function pivotAlias(component: PlannedComponent): SQL {
  return sql`${sql.identifier(component.alias)}`;
}

// Predicado de UM componente: a metrica dele mais os filtros que se aplicam a
// ele. Componentes diferentes podem ter filtros diferentes — e o que faz o CPL
// (spend inteiro / actions do tipo lead) sair certo.
function componentPredicate(component: PlannedComponent): SQL {
  const filters = component.filters;
  if (Object.keys(filters).length === 0) {
    return sql`"metric" = ${component.storedMetric}`;
  }
  // `@>` (containment) usa o indice GIN de `dimensions` criado na F2-T2.
  return sql`("metric" = ${component.storedMetric} AND "dimensions" @> ${JSON.stringify(filters)}::jsonb)`;
}

function bucketExpr(plan: QueryPlan): SQL {
  // ⚠️ `AT TIME ZONE 'UTC'` nos dois lados de proposito: sem isso o balde
  // dependeria do TimeZone da sessao do Postgres, e o driver ainda leria o
  // `timestamp` sem fuso como hora local. Os pontos sao gravados como
  // meia-noite UTC (F2-T3/T5/T6), entao truncar em UTC preserva o dia da fonte.
  return sql`date_trunc(${plan.bucket}::text, "ts" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
}

function dimensionExpr(plan: QueryPlan): SQL {
  const breakdown = plan.breakdown;
  if (!breakdown) {
    return sql`NULL::text`;
  }
  if (breakdown.kind === 'column') {
    // Conjunto fechado: nunca ha identificador vindo do usuario aqui.
    return breakdown.key === 'source' ? sql`"source"` : sql`"account_id"`;
  }
  return sql`"dimensions" ->> ${breakdown.key}`;
}

function scopePredicate(plan: QueryPlan): SQL | null {
  const scope = plan.scope;
  if (scope === null) {
    return null;
  }
  if (scope.length === 0) {
    // 🔒 Projeto sem vinculo nao vira "sem escopo, entao tudo": vira nada.
    return sql`FALSE`;
  }
  const pairs = scope.map(
    (pair) => sql`(${pair.source}::text, ${pair.accountId}::text)`,
  );
  return sql`("source", "account_id") IN (${sql.join(pairs, sql`, `)})`;
}

// ESTAGIO 1 — pivo. Uma linha por ponto de origem (fonte, conta, dimensoes,
// instante) com uma coluna por componente. E aqui que valores da MESMA linha
// ficam pareados, que e o que a media ponderada precisa (posicao e impressoes
// do mesmo dia e da mesma query).
//
// `max(...) FILTER (...)` e exato, nao uma escolha arbitraria: a UNIQUE de
// idempotencia da F2-T2 garante no maximo uma linha por (tenant, fonte, conta,
// metrica, granularidade, dimensoes, instante).
function pivotStage(plan: QueryPlan, tenantId: string): SQL {
  const columns = plan.components.map(
    (component) =>
      sql`max("value") FILTER (WHERE ${componentPredicate(component)}) AS ${pivotAlias(component)}`,
  );

  const predicates: SQL[] = [
    sql`"tenant_id" = ${tenantId}::uuid`,
    // Fixar a granularidade evita somar uma futura ingestao horaria em cima da
    // diaria da mesma conta.
    sql`"granularity" = ${plan.granularity}`,
    sql`"ts" >= ${plan.from.toISOString()}::timestamptz`,
    sql`"ts" < ${plan.to.toISOString()}::timestamptz`,
    sql`(${sql.join(plan.components.map(componentPredicate), sql` OR `)})`,
  ];
  if (plan.source !== null) {
    predicates.push(sql`"source" = ${plan.source}`);
  }
  if (plan.accountId !== null) {
    predicates.push(sql`"account_id" = ${plan.accountId}`);
  }
  const scope = scopePredicate(plan);
  if (scope !== null) {
    predicates.push(scope);
  }

  return sql`
    SELECT
      ${bucketExpr(plan)} AS bucket,
      ${dimensionExpr(plan)} AS dim,
      "source",
      "account_id",
      "dimensions_hash",
      "ts",
      ${sql.join(columns, sql`, `)}
    FROM "metric_points"
    WHERE ${sql.join(predicates, sql` AND `)}
    GROUP BY 1, 2, 3, 4, 5, 6
  `;
}

// Apelidos dos acumuladores de um componente. Duas colunas para media ponderada
// (numerador e denominador), uma para o resto.
function accumulatorNames(component: PlannedComponent): {
  value: string;
  numerator: string;
  denominator: string;
} {
  return {
    value: `v_${component.alias}`,
    numerator: `n_${component.alias}`,
    denominator: `d_${component.alias}`,
  };
}

// ESTAGIO 2 — por entidade (fonte + conta). Existe por causa dos gauges: o
// total de seguidores de duas contas e "ultimo de cada uma, somados". Fechar o
// `last` aqui e depois somar e a unica ordem que da o numero certo; para as
// medidas que somam, somar em dois passos e inofensivo.
function entityStage(plan: QueryPlan, shape: QueryShape): SQL {
  const columns: SQL[] = [];
  const groupBy: SQL[] = [];

  // O agrupamento sai da FORMA, nao do plano: o total de uma consulta com
  // breakdown e o total do periodo inteiro, nao o da primeira linha da quebra.
  if (shape === 'timeseries') {
    columns.push(sql`bucket`);
    groupBy.push(sql`bucket`);
  }
  if (shape === 'breakdown') {
    columns.push(sql`dim`);
    groupBy.push(sql`dim`);
  }
  columns.push(sql`"source"`, sql`"account_id"`);
  groupBy.push(sql`"source"`, sql`"account_id"`);

  for (const component of plan.components) {
    const names = accumulatorNames(component);
    const value = pivotAlias(component);
    switch (component.aggregation.kind) {
      case 'sum':
        columns.push(sql`sum(${value}) AS ${sql.identifier(names.value)}`);
        break;
      case 'last': {
        // `last(valor, tempo)` e hyperfunction do TimescaleDB — o mesmo banco
        // que ja escolhemos para a hypertable.
        columns.push(
          sql`last(${value}, "ts") FILTER (WHERE ${value} IS NOT NULL) AS ${sql.identifier(names.value)}`,
        );
        break;
      }
      case 'weighted_avg': {
        const weight = sql.identifier(component.weightAlias as string);
        columns.push(
          sql`sum(${value} * ${weight}) AS ${sql.identifier(names.numerator)}`,
          // O peso so conta onde a metrica existe: um dia sem posicao nao pode
          // inflar o denominador com as impressoes daquele dia.
          sql`sum(${weight}) FILTER (WHERE ${value} IS NOT NULL) AS ${sql.identifier(names.denominator)}`,
        );
        break;
      }
    }
  }

  return sql`
    SELECT ${sql.join(columns, sql`, `)}
    FROM pivot
    GROUP BY ${sql.join(groupBy, sql`, `)}
  `;
}

// Valor de UM componente depois de agregado: e por isso que toda metrica cabe
// na mesma forma. Uma medida e o proprio valor; um ratio combina dois destes.
function componentValue(component: PlannedComponent): SQL {
  const names = accumulatorNames(component);
  if (component.aggregation.kind === 'weighted_avg') {
    return sql`sum(${sql.identifier(names.numerator)}) / NULLIF(sum(${sql.identifier(names.denominator)}), 0)`;
  }
  return sql`sum(${sql.identifier(names.value)})`;
}

// ESTAGIO 3 — total. Soma as entidades e SO ENTAO aplica a formula.
//
// 🔴 A ordem e o card inteiro: dividir depois de somar da
// SUM(clicks)/SUM(impressions); dividir antes daria a media dos CTRs diarios,
// que e outro numero. Como serie, breakdown e comparacao passam todos por aqui,
// nao existe caminho que produza a segunda resposta.
function valueExpr(plan: QueryPlan): SQL {
  const byAlias = new Map(plan.components.map((c) => [c.alias, c]));
  const numerator = componentValue(
    byAlias.get(plan.numeratorAlias) as PlannedComponent,
  );
  if (plan.denominatorAlias === null) {
    return numerator;
  }
  const denominator = componentValue(
    byAlias.get(plan.denominatorAlias) as PlannedComponent,
  );
  const ratio = sql`(${numerator}) / NULLIF((${denominator}), 0)`;
  return plan.scale === 1
    ? ratio
    : sql`(${ratio}) * ${plan.scale}::double precision`;
}

// Nome da coluna que devolve o valor agregado de cada componente. O servico usa
// isso para montar o `components` da resposta — os numeros que entraram na
// conta, que sao o conteudo do "Explain this metric".
export function componentColumn(component: PlannedComponent): string {
  return `c_${component.alias}`;
}

export function buildMetricQuery(
  plan: QueryPlan,
  shape: QueryShape,
  tenantId: string,
): SQL {
  const columns: SQL[] = [];
  const groupBy: SQL[] = [];

  if (shape === 'timeseries') {
    columns.push(sql`bucket`);
    groupBy.push(sql`bucket`);
  } else {
    columns.push(sql`NULL::timestamptz AS bucket`);
  }
  if (shape === 'breakdown') {
    columns.push(sql`dim`);
    groupBy.push(sql`dim`);
  } else {
    columns.push(sql`NULL::text AS dim`);
  }

  columns.push(sql`${valueExpr(plan)} AS "value"`);
  for (const component of plan.components) {
    columns.push(
      sql`${componentValue(component)} AS ${sql.identifier(componentColumn(component))}`,
    );
  }
  // Quais fontes entraram no numero. Factual, e util quando uma metrica existe
  // em varias fontes (cliques pagos e organicos caem na mesma coluna).
  columns.push(
    sql`array_agg(DISTINCT "source") FILTER (WHERE "source" IS NOT NULL) AS sources`,
  );

  const grouping =
    groupBy.length > 0 ? sql` GROUP BY ${sql.join(groupBy, sql`, `)}` : sql``;

  let tail = sql``;
  if (shape === 'timeseries') {
    tail = sql` ORDER BY bucket ASC`;
  } else if (shape === 'breakdown') {
    const direction = plan.order === 'asc' ? sql`ASC` : sql`DESC`;
    tail = sql` ORDER BY "value" ${direction} NULLS LAST LIMIT ${plan.limit}`;
  }

  return sql`
    WITH pivot AS (${pivotStage(plan, tenantId)}),
         entity AS (${entityStage(plan, shape)})
    SELECT ${sql.join(columns, sql`, `)}
    FROM entity${grouping}${tail}
  `;
}
