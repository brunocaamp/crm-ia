import { canonicalizeDimensions, dimensionsHash } from './dimensions';

describe('dimensionsHash', () => {
  it('e estavel independente da ordem das chaves', () => {
    const a = dimensionsHash({ campaign_id: 'c1', adset_id: 'a9' });
    const b = dimensionsHash({ adset_id: 'a9', campaign_id: 'c1' });
    expect(a).toBe(b);
  });

  it('trata numero e string equivalentes como a MESMA dimensao', () => {
    // A API de um provedor pode devolver o id ora como number ora como string;
    // se isso mudasse o hash, o mesmo ponto entraria duas vezes.
    expect(dimensionsHash({ campaign_id: 123 })).toBe(
      dimensionsHash({ campaign_id: '123' }),
    );
  });

  it('dimensoes diferentes geram hashes diferentes', () => {
    expect(dimensionsHash({ campaign_id: 'c1' })).not.toBe(
      dimensionsHash({ campaign_id: 'c2' }),
    );
    // Chave diferente com mesmo valor tambem separa.
    expect(dimensionsHash({ campaign_id: 'x' })).not.toBe(
      dimensionsHash({ adset_id: 'x' }),
    );
  });

  it('objeto vazio tem hash proprio e estavel', () => {
    expect(dimensionsHash({})).toBe(dimensionsHash({}));
    expect(dimensionsHash({})).not.toBe(dimensionsHash({ a: '1' }));
  });

  it('ignora chaves nulas/indefinidas (nao mudam a identidade)', () => {
    const dims = { campaign_id: 'c1', extra: undefined } as unknown as Record<
      string,
      string
    >;
    expect(dimensionsHash(dims)).toBe(dimensionsHash({ campaign_id: 'c1' }));
  });

  it('a forma canonica e JSON de pares ordenados', () => {
    expect(canonicalizeDimensions({ b: 2, a: '1' })).toBe(
      '[["a","1"],["b","2"]]',
    );
  });
});
