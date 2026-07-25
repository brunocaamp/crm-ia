import { Injectable } from '@nestjs/common';
import type { SourceAdapter } from './adapter.interface';
import { FakeSourceAdapter } from './adapters/fake.adapter';

// Catalogo dos adapters disponiveis (F2-T2). E o unico lugar que precisa mudar
// para uma fonte nova entrar no framework — nem controller, nem worker, nem
// migration sabem que adapters existem.
//
// Hoje so o `fake` (o card entrega o framework; os adapters reais vem depois).
@Injectable()
export class AdapterRegistry {
  private readonly adapters = new Map<string, SourceAdapter>();

  constructor(fake: FakeSourceAdapter) {
    for (const adapter of [fake]) {
      this.adapters.set(adapter.id, adapter);
    }
  }

  has(id: string): boolean {
    return this.adapters.has(id);
  }

  // null (nao throw) para o chamador escolher o erro: 400 no controller,
  // job `failed` no worker.
  get(id: string): SourceAdapter | null {
    return this.adapters.get(id) ?? null;
  }

  list(): SourceAdapter[] {
    return [...this.adapters.values()];
  }
}
