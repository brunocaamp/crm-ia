import { Injectable } from '@nestjs/common';
import type { SourceAdapter } from './adapter.interface';
import { FakeSourceAdapter } from './adapters/fake.adapter';
import { MetaAdsSourceAdapter } from './adapters/meta-ads/meta-ads.adapter';

// Catalogo dos adapters disponiveis (F2-T2). E o unico lugar que precisa mudar
// para uma fonte nova entrar no framework — nem controller, nem worker, nem
// migration sabem que adapters existem.
//
// `fake` (exemplo do framework) + `meta_ads` (F2-T3, primeira fonte real). Que
// o Meta tenha entrado sem migration e sem tocar sink/scheduler/controller e a
// prova de que o contrato da F2-T2 pegou.
@Injectable()
export class AdapterRegistry {
  private readonly adapters = new Map<string, SourceAdapter>();

  constructor(fake: FakeSourceAdapter, metaAds: MetaAdsSourceAdapter) {
    for (const adapter of [fake, metaAds]) {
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
