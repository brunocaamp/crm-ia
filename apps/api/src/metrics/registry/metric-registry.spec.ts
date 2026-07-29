import { GOOGLE_ADS_SOURCE_ID } from '../../etl/adapters/google-ads/google-ads.adapter';
import { GSC_SOURCE_ID } from '../../etl/adapters/gsc/gsc.adapter';
import { INSTAGRAM_SOURCE_ID } from '../../etl/adapters/instagram/instagram.adapter';
import { META_ADS_SOURCE_ID } from '../../etl/adapters/meta-ads/meta-ads.adapter';
import {
  ALL_DEFINITIONS,
  componentsOf,
  getDefinition,
  listMetrics,
  resolveById,
} from './metric-registry';

// Modulo puro: nada aqui toca banco, rede ou credencial.
//
// O registro e a DEFINICAO UNICA de cada metrica. Um erro aqui (componente que
// nao existe, peso errado, fonte com typo) nao quebra o build — ele devolve um
// numero errado com cara de certo. Dai a densidade destes testes.

describe('registro de metricas', () => {
  it('ids sao unicos', () => {
    const ids = ALL_DEFINITIONS.map((definition) => definition.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('todo componente referenciado existe como medida', () => {
    for (const definition of ALL_DEFINITIONS) {
      if (definition.kind === 'ratio') {
        expect(getDefinition(definition.numerator)?.kind).toBe('measure');
        expect(getDefinition(definition.denominator)?.kind).toBe('measure');
      } else if (definition.aggregation.kind === 'weighted_avg') {
        expect(getDefinition(definition.aggregation.weight)?.kind).toBe(
          'measure',
        );
      }
    }
  });

  // Os ids de fonte sao string literal no registro (a coluna `source` e `text`
  // para nao exigir migration por adapter novo). Este teste e o que impede que
  // um rename num adapter deixe o registro apontando para o vazio.
  it('as fontes citadas sao as mesmas dos adapters', () => {
    const known = new Set([
      META_ADS_SOURCE_ID,
      GOOGLE_ADS_SOURCE_ID,
      INSTAGRAM_SOURCE_ID,
      GSC_SOURCE_ID,
    ]);
    for (const metric of listMetrics()) {
      for (const source of metric.sources) {
        expect(known).toContain(source);
      }
    }
  });

  it('os componentes de uma medida ponderada incluem o peso', () => {
    const position = getDefinition('position');
    expect(position).toBeDefined();
    expect(componentsOf(position!).map((m) => m.id)).toEqual([
      'position',
      'impressions',
    ]);
  });

  it('os componentes de um ratio sao numerador e denominador', () => {
    expect(componentsOf(getDefinition('ctr')!).map((m) => m.id)).toEqual([
      'clicks',
      'impressions',
    ]);
  });
});

// 🔴 A regra que evita o erro mais caro e mais invisivel do projeto: os
// adapters ingerem a MESMA conta em varios niveis (conta, campanha, adset), e a
// linha de conta ja E a soma das campanhas. Somar niveis triplica o
// investimento e o numero continua parecendo plausivel.
describe('exigencia implicita de `level`', () => {
  it('toda metrica que carrega `level` exige `level`', () => {
    for (const metric of listMetrics()) {
      if (metric.filterDimensions.includes('level')) {
        expect(metric.requiresDimension).toContain('level');
      }
    }
  });

  it('a exigencia nao e declarada entrada por entrada (e derivada)', () => {
    // `spend` nao declara nada e mesmo assim exige — e o que faz uma medida
    // nova herdar a protecao de graca.
    const spend = getDefinition('spend');
    expect(spend?.requiresDimension).toBeUndefined();
    expect(resolveById('spend').requiresDimension).toEqual(['level']);
  });
});

// 🔴 A distincao que faz o CPL existir. Filtrar e quebrar NAO sao a mesma coisa:
// um filtro se aplica so aos componentes que carregam a chave; uma quebra exige
// a chave em TODOS (senao o split e indefinido).
describe('dimensoes de filtro (uniao) x de quebra (intersecao)', () => {
  it('cpa aceita action_type no FILTRO', () => {
    expect(resolveById('cpa').filterDimensions).toContain('action_type');
  });

  it('cpa NAO aceita action_type na QUEBRA (nao ha como ratear spend)', () => {
    expect(resolveById('cpa').breakdownDimensions).not.toContain('action_type');
  });

  it('cpa exige action_type — o que sobra e fixar no filtro', () => {
    expect(resolveById('cpa').requiresDimension).toContain('action_type');
  });

  it('`actions` sozinha PODE ser quebrada por action_type (um por tipo, sem soma)', () => {
    expect(resolveById('actions').breakdownDimensions).toContain('action_type');
  });

  // O IG tem impressoes de post, mas nao cliques: CTR por post nao existe.
  it('ctr perde media_id na intersecao', () => {
    const ctr = resolveById('ctr');
    expect(resolveById('impressions').filterDimensions).toContain('media_id');
    expect(ctr.breakdownDimensions).not.toContain('media_id');
  });

  it('fonte e conta sao sempre quebraveis (sao coluna, nao dimensao)', () => {
    for (const metric of listMetrics()) {
      expect(metric.breakdownDimensions).toContain('source');
      expect(metric.breakdownDimensions).toContain('account_id');
    }
  });
});

describe('disponibilidade derivada por intersecao de fontes', () => {
  it('roas fica indisponivel sozinho — nenhuma fonte emite receita', () => {
    const roas = resolveById('roas');
    expect(resolveById('revenue').sources).toEqual([]);
    expect(roas.sources).toEqual([]);
    expect(roas.available).toBe(false);
    // A definicao existe mesmo indisponivel: no dia em que um adapter emitir
    // `revenue`, ROAS liga sem tocar em codigo.
    expect(roas.formula).toBe('revenue / spend');
  });

  it('cpc so existe onde ha investimento E cliques', () => {
    expect([...resolveById('cpc').sources].sort()).toEqual([
      'google_ads',
      'meta_ads',
    ]);
  });

  it('ctr existe tambem na busca organica (mesma coluna, outra fonte)', () => {
    expect(resolveById('ctr').sources).toContain('gsc');
    expect(resolveById('ctr').available).toBe(true);
  });
});

describe('formulas do catalogo', () => {
  it('ratio mostra a divisao e a escala', () => {
    expect(resolveById('ctr').formula).toBe('clicks / impressions × 100');
    expect(resolveById('cpm').formula).toBe('spend / impressions × 1000');
    expect(resolveById('cpa').formula).toBe('spend / actions');
  });

  it('medida mostra COMO agrega, que e a parte que diverge', () => {
    expect(resolveById('spend').formula).toBe('soma(spend)');
    expect(resolveById('position').formula).toBe(
      'media de position ponderada por impressions',
    );
    expect(resolveById('followers').formula).toContain('ultimo valor');
  });

  // `cpa_reported` le `cost_per_action`: o nome do provedor engana o suficiente
  // para justificar um id proprio.
  it('cpa_reported le a coluna do provedor, nao uma coluna `cpa_reported`', () => {
    expect(resolveById('cpa_reported').components).toContain('cost_per_action');
  });
});

describe('metricas nao aditivas', () => {
  it('alcance e marcado como nao aditivo (dedup por janela)', () => {
    expect(resolveById('reach').additive).toBe(false);
    expect(resolveById('reach').note).toContain('superestima');
  });

  it('cliques e impressoes sao aditivos', () => {
    expect(resolveById('clicks').additive).toBe(true);
    expect(resolveById('impressions').additive).toBe(true);
  });
});

describe('resolveById', () => {
  it('metrica desconhecida levanta erro tipado', () => {
    expect(() => resolveById('cpl')).toThrow('metrica desconhecida');
  });
});
