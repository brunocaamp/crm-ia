// Tipos da camada semantica de metricas (F2-T7).
//
// O PROBLEMA que este modulo resolve: `metric_points` guarda numeros, nao
// significado. Um CTR de 3 dias (10/1000, 5/100, 30/900) da 3.11% pela media
// dos CTRs diarios e 2.25% por SUM(clicks)/SUM(impressions) — os dois sao
// calculaveis hoje, e nada impede que o dashboard use um e o "Explain this
// metric" use o outro. Aqui a definicao passa a ser UMA, e a agregacao correta
// vira propriedade da definicao, nao disciplina de quem escreve a query.

// Unidade, para o front formatar sem adivinhar.
export type MetricUnit = 'currency' | 'count' | 'percent' | 'rank' | 'ratio';

// COMO a medida agrega ao juntar dias e entidades. E o campo que impede a
// divergencia de numeros — cada espécie de metrica tem uma resposta so.
export type MeasureAggregation =
  // Contagens e dinheiro: somam.
  | { readonly kind: 'sum' }
  // Media PONDERADA por outra medida. A posicao media do GSC e o caso: a media
  // simples de 30 dias trata um dia de 3 impressoes igual a um de 30 mil.
  | { readonly kind: 'weighted_avg'; readonly weight: string }
  // Gauge (estoque, nao fluxo): o total de seguidores de ontem e hoje nao soma.
  // Vale o ultimo valor de cada entidade — e ai sim soma ENTRE entidades.
  | { readonly kind: 'last' };

interface MetricCommon {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly unit: MetricUnit;
  // Dimensoes que a metrica precisa ter RESOLVIDA (fixada no filtro, ou usada
  // como breakdown quando ela for valida para todos os componentes) para o
  // numero fazer sentido. Duas aparecem aqui, e as duas evitam CONTAGEM DUPLA:
  //
  //   `level`       — os adapters ingerem a mesma conta em varios niveis
  //                   (conta, campanha, adset...). Somar niveis soma o mesmo
  //                   investimento tres vezes.
  //   `action_type` — os tipos se sobrepoem: `lead` e
  //                   `offsite_conversion.fb_pixel_lead` contam o mesmo evento
  //                   (F2-T3), e o `all` do Google CONTEM as categorias (F2-T4).
  readonly requiresDimension?: readonly string[];
  // Observacao que viaja no catalogo e no "Explain this metric".
  readonly note?: string;
}

// Metrica GRAVADA em metric_points.
export interface MeasureDefinition extends MetricCommon {
  readonly kind: 'measure';
  // Nome da metrica na hypertable. Quase sempre igual ao `id`; difere quando o
  // nome do provedor engana (ver `cpa_reported` -> `cost_per_action`).
  readonly storedMetric: string;
  readonly aggregation: MeasureAggregation;
  // Chaves de `dimensions` que esta medida carrega. Serve de allowlist para
  // filtro/breakdown — entrada de usuario nunca chega crua ao SQL.
  readonly dimensions: readonly string[];
  // `false` quando somar linhas distorce o numero. `reach` sao PESSOAS
  // deduplicadas: somar dois dias conta duas vezes quem voltou. Nao bloqueia a
  // consulta (todo BI soma alcance) — o aviso viaja junto do numero.
  readonly additive: boolean;
  // Fontes que emitem esta medida hoje. E o que decide a disponibilidade das
  // metricas derivadas, por intersecao.
  readonly sources: readonly string[];
}

// Metrica DERIVADA: nunca lida da tabela, sempre calculada sobre medidas JA
// agregadas. E o que sobrevive a agregacao.
//
// Consequencia deliberada: `ctr`/`cpc`/`cpm` continuam sendo gravados pelos
// adapters (numero do proprio provedor), mas a camada NUNCA os le sob esses
// ids. Sao identidade aritmetica dos componentes, entao derivar nao muda o
// valor de uma linha — e mantem o valor certo em qualquer agregacao.
export interface RatioDefinition extends MetricCommon {
  readonly kind: 'ratio';
  readonly numerator: string;
  readonly denominator: string;
  // 100 para percentual (CTR), 1000 para CPM, 1 para o resto.
  readonly scale: number;
}

export type MetricDefinition = MeasureDefinition | RatioDefinition;

// Como a metrica aparece no catalogo e no payload do "Explain this metric":
// tudo que a definicao declara, mais o que e DERIVADO dela (dimensoes validas,
// fontes, disponibilidade). Derivar em vez de declarar evita que a tabela e a
// realidade se separem com o tempo.
export interface ResolvedMetric {
  readonly id: string;
  readonly kind: MetricDefinition['kind'];
  readonly label: string;
  readonly description: string;
  readonly unit: MetricUnit;
  // Formula em texto, para o humano conferir de onde saiu o numero.
  readonly formula: string;
  // 🔴 As duas listas sao DIFERENTES de proposito, e a diferenca e o que faz o
  // CPL existir:
  //
  //   filtrar   = UNIAO das dimensoes dos componentes. Um filtro se aplica aos
  //               componentes que carregam aquela chave e deixa os outros em
  //               paz. `cpa` com `action_type=lead` filtra as `actions` e usa o
  //               `spend` INTEIRO — que e a definicao de custo por lead.
  //   quebrar   = INTERSECAO. Todo componente precisa carregar a chave, senao o
  //               split e indefinido: nao ha como ratear `spend` por tipo de
  //               acao. Por isso `cpa` so aceita `action_type` FIXADO.
  readonly filterDimensions: readonly string[];
  readonly breakdownDimensions: readonly string[];
  readonly requiresDimension: readonly string[];
  readonly sources: readonly string[];
  // `false` quando nenhuma fonte ingerida hoje alimenta a metrica (ROAS, ate
  // alguem emitir `revenue`). A consulta devolve null, nunca um numero.
  readonly available: boolean;
  readonly additive: boolean;
  // Medidas de metric_points que a consulta le. Sao estes numeros que a
  // resposta devolve ao lado do valor.
  readonly components: readonly string[];
  readonly note?: string;
}
