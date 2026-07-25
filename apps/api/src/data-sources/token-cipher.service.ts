import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { Injectable, Optional } from '@nestjs/common';

// AES-256-GCM: 12B nonce (recomendado p/ GCM), 16B auth tag, chave de 32B.
const IV_BYTES = 12;
const KEY_BYTES = 32;
const ALGORITHM = 'aes-256-gcm';

// Formato em repouso do segredo: ivB64.tagB64.ctB64 — self-describing, uma
// coluna text por token. A key_version viaja fora (coluna propria), entao um
// mesmo registro so usa uma chave.
export interface EncryptedSecret {
  enc: string;
  keyVersion: number;
}

interface Keyring {
  keys: Map<number, Buffer>;
  activeVersion: number;
}

// Chave INSEGURA de dev (exatamente 32B). Em producao, DATA_SOURCE_ENC_KEYS +
// DATA_SOURCE_ENC_ACTIVE_KEY vem do gerenciador de segredos — nunca do codigo.
const DEV_INSECURE_KEY = Buffer.from(
  'dev-insecure-data-source-enc-key',
  'utf8',
);

// Le o keyring do ambiente. DATA_SOURCE_ENC_KEYS = JSON {"1":"<base64 32B>"}.
// Multiplas versoes convivem (rotacao): encrypt usa a ativa; decrypt escolhe
// pela versao gravada. Falha fechada se a env existir mas estiver malformada.
function loadKeyringFromEnv(): Keyring {
  const raw = process.env.DATA_SOURCE_ENC_KEYS;
  if (!raw) {
    return { keys: new Map([[1, DEV_INSECURE_KEY]]), activeVersion: 1 };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('DATA_SOURCE_ENC_KEYS nao e JSON valido');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(
      'DATA_SOURCE_ENC_KEYS deve ser um objeto {versao: chaveB64}',
    );
  }

  const keys = new Map<number, Buffer>();
  for (const [versionStr, value] of Object.entries(parsed)) {
    const version = Number(versionStr);
    if (!Number.isInteger(version) || version < 1) {
      throw new Error(
        `versao de chave invalida em DATA_SOURCE_ENC_KEYS: ${versionStr}`,
      );
    }
    if (typeof value !== 'string') {
      throw new Error(`chave da versao ${version} deve ser string base64`);
    }
    const key = Buffer.from(value, 'base64');
    if (key.length !== KEY_BYTES) {
      throw new Error(`chave da versao ${version} deve ter ${KEY_BYTES} bytes`);
    }
    keys.set(version, key);
  }
  if (keys.size === 0) {
    throw new Error('DATA_SOURCE_ENC_KEYS nao contem nenhuma chave');
  }

  const activeVersion = Number(process.env.DATA_SOURCE_ENC_ACTIVE_KEY ?? '');
  if (!keys.has(activeVersion)) {
    throw new Error(
      'DATA_SOURCE_ENC_ACTIVE_KEY nao aponta uma versao presente',
    );
  }
  return { keys, activeVersion };
}

// Cofre de tokens (F2-T1). Criptografa/decripta segredos de OAuth em repouso.
// NUNCA loga chave nem plaintext. AES-256-GCM garante confidencialidade E
// integridade (adulteracao do ciphertext/tag => decrypt lanca).
@Injectable()
export class TokenCipherService {
  private readonly keyring: Keyring;

  // @Optional: sem provider de Keyring no modulo, a injecao do Nest passa
  // undefined e caimos no keyring do ambiente. O parametro existe so para os
  // testes (withKeyring) construirem um cofre com chaves explicitas.
  constructor(@Optional() keyring?: Keyring) {
    this.keyring = keyring ?? loadKeyringFromEnv();
  }

  private keyFor(version: number): Buffer {
    const key = this.keyring.keys.get(version);
    if (!key) {
      throw new Error(
        `sem chave para a versao ${version} (rotacao incompleta?)`,
      );
    }
    return key;
  }

  encrypt(plaintext: string): EncryptedSecret {
    const version = this.keyring.activeVersion;
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.keyFor(version), iv);
    const ciphertext = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    const enc = `${iv.toString('base64')}.${tag.toString('base64')}.${ciphertext.toString('base64')}`;
    return { enc, keyVersion: version };
  }

  decrypt(enc: string, keyVersion: number): string {
    const parts = enc.split('.');
    if (parts.length !== 3) {
      throw new Error('segredo criptografado em formato invalido');
    }
    const [ivB64, tagB64, ctB64] = parts;
    const iv = Buffer.from(ivB64, 'base64');
    const tag = Buffer.from(tagB64, 'base64');
    const ciphertext = Buffer.from(ctB64, 'base64');
    if (iv.length !== IV_BYTES) {
      throw new Error('nonce em formato invalido');
    }
    const decipher = createDecipheriv(ALGORITHM, this.keyFor(keyVersion), iv);
    decipher.setAuthTag(tag);
    // final() lanca se a tag GCM nao confere (adulteracao / chave errada).
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
  }

  // Helper para testes de rotacao: constroi um cofre com um keyring explicito.
  static withKeyring(
    keys: Record<number, Buffer>,
    activeVersion: number,
  ): TokenCipherService {
    const map = new Map<number, Buffer>(
      Object.entries(keys).map(([v, k]) => [Number(v), k]),
    );
    return new TokenCipherService({ keys: map, activeVersion });
  }
}

// Comparacao em tempo constante (util p/ lock/token compare do scheduler).
export function safeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) {
    return false;
  }
  return timingSafeEqual(ba, bb);
}
