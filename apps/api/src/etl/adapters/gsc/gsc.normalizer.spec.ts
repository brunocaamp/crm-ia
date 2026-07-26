import {
  isGscLevel,
  LEVEL_DIMENSIONS,
  normalizeRow,
  searchRows,
  type GscRow,
} from './gsc.normalizer';

// ✅ Criterio de aceite "normalizacao" do card F2-T6. Modulo puro, logo tudo
// aqui roda sem rede, sem banco e sem credencial.

const DAY = new Date('2026-06-01T00:00:00.000Z');

// Linha tipica do Search Analytics com dimensoes [date, query].
const QUERY_ROW: GscRow = {
  keys: ['2026-06-01', 'agencia de trafego pago'],
  clicks: 12,
  impressions: 340,
  ctr: 0.0352941,
  position: 8.4,
};

function byMetric(points: ReturnType<typeof normalizeRow>) {
  return new Map(points.map((point) => [point.metric, point]));
}

describe('normalizeRow', () => {
  it('as quatro metricas do GSC viram ponto', () => {
    const points = byMetric(normalizeRow(QUERY_ROW, 'query'));

    expect(points.get('clicks')?.value).toBe(12);
    expect(points.get('impressions')?.value).toBe(340);
    expect(points.get('position')?.value).toBeCloseTo(8.4);
  });

  // Sem isso, `ctr` do GSC (0.035) e do Meta (3.5) conviveriam na mesma coluna
  // em escalas diferentes.
  it('CTR vem em FRACAO e e gravado em PERCENTUAL (como as outras fontes)', () => {
    const points = byMetric(normalizeRow(QUERY_ROW, 'query'));
    expect(points.get('ctr')?.value).toBeCloseTo(3.52941);
  });

  it('a data sai da PRIMEIRA chave (meia-noite UTC)', () => {
    const points = normalizeRow(QUERY_ROW, 'query');
    expect(points.every((point) => point.ts.getTime() === DAY.getTime())).toBe(
      true,
    );
  });

  // 🔒 Aqui query/page PODEM ser dimensao: sao a identidade da linha, nao um
  // atributo mutavel de uma entidade (ao contrario do nome de campanha da F2-T3).
  it('o termo buscado vira dimensao `query`', () => {
    const [point] = normalizeRow(QUERY_ROW, 'query');
    expect(point.dimensions).toEqual({
      level: 'query',
      query: 'agencia de trafego pago',
    });
  });

  it('a URL vira dimensao `page`', () => {
    const [point] = normalizeRow(
      { ...QUERY_ROW, keys: ['2026-06-01', 'https://exemplo.com/blog/post'] },
      'page',
    );
    expect(point.dimensions).toEqual({
      level: 'page',
      page: 'https://exemplo.com/blog/post',
    });
  });

  it('o nivel `site` nao inventa dimensao', () => {
    const [point] = normalizeRow(
      { ...QUERY_ROW, keys: ['2026-06-01'] },
      'site',
    );
    expect(point.dimensions).toEqual({ level: 'site' });
  });

  // 🔴 `keys` e POSICIONAL e nao vem rotulado: uma linha com o numero errado de
  // chaves gravaria a query na dimensao errada, sem erro nenhum.
  it('keys fora do formato do nivel derruba a linha (nao grava trocado)', () => {
    // Faltando a chave da query.
    expect(
      normalizeRow({ ...QUERY_ROW, keys: ['2026-06-01'] }, 'query'),
    ).toEqual([]);
    // Sobrando (veio [date, query, page] onde se pediu [date, query]).
    expect(
      normalizeRow(
        { ...QUERY_ROW, keys: ['2026-06-01', 'termo', 'https://x/'] },
        'query',
      ),
    ).toEqual([]);
    expect(
      normalizeRow({ ...QUERY_ROW, keys: 'nao-e-array' }, 'query'),
    ).toEqual([]);
  });

  it('linha sem data utilizavel e descartada', () => {
    for (const date of [undefined, '', 'ontem', '2026-06', 42]) {
      expect(
        normalizeRow({ ...QUERY_ROW, keys: [date, 'termo'] }, 'query'),
      ).toEqual([]);
    }
  });

  // Sem este corte, todas as queries do dia colidiriam em `{level:'query'}` e
  // uma sobrescreveria a outra pelo ON CONFLICT.
  it('linha sem o termo/URL e descartada (senao colidiria a serie)', () => {
    expect(
      normalizeRow({ ...QUERY_ROW, keys: ['2026-06-01', ''] }, 'query'),
    ).toEqual([]);
    expect(
      normalizeRow({ ...QUERY_ROW, keys: ['2026-06-01', '   '] }, 'query'),
    ).toEqual([]);
  });

  it('campo ausente e OMITIDO, nunca convertido em zero', () => {
    // `position` 0 significaria "1o lugar absoluto" — o oposto de "nao sei".
    const semPosicao: GscRow = {
      keys: ['2026-06-01', 'termo'],
      clicks: 3,
      impressions: 50,
    };
    const metrics = normalizeRow(semPosicao, 'query').map(
      (point) => point.metric,
    );

    expect(metrics).toEqual(['clicks', 'impressions']);
  });

  it('valor nao-numerico e descartado (nao vira NaN na hypertable)', () => {
    const podre: GscRow = {
      keys: ['2026-06-01', 'termo'],
      clicks: 'muitos',
      impressions: 50,
    };
    expect(normalizeRow(podre, 'query').map((point) => point.metric)).toEqual([
      'impressions',
    ]);
  });
});

describe('searchRows', () => {
  it('extrai as linhas da resposta', () => {
    expect(
      searchRows({ rows: [{ keys: ['a'] }, { keys: ['b'] }] }),
    ).toHaveLength(2);
  });

  // Resposta sem `rows` e o caso NORMAL do GSC para dia ainda nao fechado.
  it('resposta sem `rows` e pagina vazia, nao erro', () => {
    expect(searchRows({})).toEqual([]);
    expect(searchRows({ rows: 'nao-e-array' })).toEqual([]);
    expect(searchRows({ rows: [null, { keys: ['a'] }] })).toHaveLength(1);
  });
});

describe('LEVEL_DIMENSIONS', () => {
  // A ordem aqui e o contrato com `keys` da resposta: e o mesmo array que vai na
  // requisicao e que o normalizer usa para ler de volta.
  it('a data e SEMPRE a primeira dimensao', () => {
    for (const level of ['site', 'query', 'page'] as const) {
      expect(LEVEL_DIMENSIONS[level][0]).toBe('date');
    }
  });

  it('cada nivel pede so a sua dimensao (nao o produto cartesiano)', () => {
    expect(LEVEL_DIMENSIONS.site).toEqual(['date']);
    expect(LEVEL_DIMENSIONS.query).toEqual(['date', 'query']);
    expect(LEVEL_DIMENSIONS.page).toEqual(['date', 'page']);
  });
});

describe('isGscLevel', () => {
  it('aceita so os niveis conhecidos', () => {
    expect(isGscLevel('query')).toBe(true);
    expect(isGscLevel('page')).toBe(true);
    expect(isGscLevel('site')).toBe(true);
    expect(isGscLevel('country')).toBe(false);
    expect(isGscLevel('')).toBe(false);
  });
});
