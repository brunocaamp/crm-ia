import { randomBytes } from 'node:crypto';
import { TokenCipherService } from './token-cipher.service';

describe('TokenCipherService (cofre de tokens)', () => {
  const keyA = randomBytes(32);
  const keyB = randomBytes(32);

  it('faz round-trip: decrypt(encrypt(x)) === x', () => {
    const cipher = TokenCipherService.withKeyring({ 1: keyA }, 1);
    const secret = 'EAAB-super-secret-oauth-token';
    const { enc, keyVersion } = cipher.encrypt(secret);

    expect(keyVersion).toBe(1);
    expect(cipher.decrypt(enc, keyVersion)).toBe(secret);
  });

  it('nunca guarda o plaintext em repouso (criptografia em repouso)', () => {
    const cipher = TokenCipherService.withKeyring({ 1: keyA }, 1);
    const secret = 'plaintext-que-nao-pode-vazar';
    const { enc } = cipher.encrypt(secret);

    expect(enc).not.toContain(secret);
    // Formato ivB64.tagB64.ctB64.
    expect(enc.split('.')).toHaveLength(3);
  });

  it('gera nonce novo a cada encrypt (mesmo texto => ciphertext diferente)', () => {
    const cipher = TokenCipherService.withKeyring({ 1: keyA }, 1);
    const a = cipher.encrypt('mesmo-texto');
    const b = cipher.encrypt('mesmo-texto');
    expect(a.enc).not.toBe(b.enc);
  });

  it('detecta adulteracao: flip de 1 byte no ciphertext faz o decrypt lancar', () => {
    const cipher = TokenCipherService.withKeyring({ 1: keyA }, 1);
    const { enc, keyVersion } = cipher.encrypt('integridade-importa');

    const [iv, tag, ct] = enc.split('.');
    const ctBuf = Buffer.from(ct, 'base64');
    ctBuf[0] ^= 0x01; // corrompe 1 bit
    const tampered = `${iv}.${tag}.${ctBuf.toString('base64')}`;

    expect(() => cipher.decrypt(tampered, keyVersion)).toThrow();
  });

  it('decripta com a chave errada => lanca (auth tag GCM nao confere)', () => {
    const enc = TokenCipherService.withKeyring({ 1: keyA }, 1).encrypt('x');
    const other = TokenCipherService.withKeyring({ 1: keyB }, 1);
    expect(() => other.decrypt(enc.enc, 1)).toThrow();
  });

  it('suporta rotacao: cofre com chave ativa nova ainda decripta versao antiga', () => {
    // Grava com a versao 1 ativa.
    const before = TokenCipherService.withKeyring({ 1: keyA }, 1);
    const legacy = before.encrypt('token-antigo');
    expect(legacy.keyVersion).toBe(1);

    // Rotaciona: agora a versao 2 e a ativa, mas a 1 continua no keyring.
    const after = TokenCipherService.withKeyring({ 1: keyA, 2: keyB }, 2);
    expect(after.decrypt(legacy.enc, 1)).toBe('token-antigo');
    // Novo material passa a usar a versao ativa.
    expect(after.encrypt('token-novo').keyVersion).toBe(2);
  });

  it('lanca se a versao pedida no decrypt nao esta no keyring', () => {
    const cipher = TokenCipherService.withKeyring({ 1: keyA }, 1);
    const { enc } = cipher.encrypt('x');
    expect(() => cipher.decrypt(enc, 99)).toThrow(/versao 99/);
  });

  describe('carga do keyring via env', () => {
    const original = { ...process.env };
    afterEach(() => {
      process.env = { ...original };
    });

    it('usa a chave de dev quando a env nao esta setada', () => {
      delete process.env.DATA_SOURCE_ENC_KEYS;
      delete process.env.DATA_SOURCE_ENC_ACTIVE_KEY;
      const cipher = new TokenCipherService();
      const { enc, keyVersion } = cipher.encrypt('dev');
      expect(cipher.decrypt(enc, keyVersion)).toBe('dev');
    });

    it('falha fechada com JSON malformado', () => {
      process.env.DATA_SOURCE_ENC_KEYS = '{nao-e-json';
      expect(() => new TokenCipherService()).toThrow();
    });

    it('rejeita chave com tamanho != 32 bytes', () => {
      process.env.DATA_SOURCE_ENC_KEYS = JSON.stringify({
        1: Buffer.from('curta').toString('base64'),
      });
      process.env.DATA_SOURCE_ENC_ACTIVE_KEY = '1';
      expect(() => new TokenCipherService()).toThrow(/32 bytes/);
    });

    it('rejeita chave ativa ausente do keyring', () => {
      process.env.DATA_SOURCE_ENC_KEYS = JSON.stringify({
        1: randomBytes(32).toString('base64'),
      });
      process.env.DATA_SOURCE_ENC_ACTIVE_KEY = '2';
      expect(() => new TokenCipherService()).toThrow();
    });
  });
});
