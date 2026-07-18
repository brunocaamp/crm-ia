import { Injectable } from '@nestjs/common';
import * as argon2 from 'argon2';

// Parametros default do pacote argon2 (argon2id, memoryCost 64MiB,
// timeCost 3, parallelism 4) ja seguem a recomendacao OWASP atual —
// nao ajustar sem justificativa registrada em ADR.
@Injectable()
export class PasswordService {
  async hash(plain: string): Promise<string> {
    return argon2.hash(plain, { type: argon2.argon2id });
  }

  async verify(hash: string, plain: string): Promise<boolean> {
    return argon2.verify(hash, plain);
  }
}
