import { Injectable } from '@nestjs/common';
import type { SourceAdapter } from './adapter.interface';
import { FakeSourceAdapter } from './adapters/fake.adapter';
import { GoogleAdsSourceAdapter } from './adapters/google-ads/google-ads.adapter';
import { InstagramSourceAdapter } from './adapters/instagram/instagram.adapter';
import { MetaAdsSourceAdapter } from './adapters/meta-ads/meta-ads.adapter';

// Catalogo dos adapters disponiveis (F2-T2). E o unico lugar que precisa mudar
// para uma fonte nova entrar no framework — nem controller, nem worker, nem
// migration sabem que adapters existem.
//
// `fake` (exemplo do framework) + `meta_ads` (F2-T3) + `google_ads` (F2-T4) +
// `instagram_insights` (F2-T5). Que as tres fontes reais tenham entrado sem
// migration e sem tocar sink/scheduler/controller e a prova de que o contrato da
// F2-T2 pegou: o Google (POST+GAQL+micros) mostrou que ele nao servia so ao
// Meta, e o Instagram (organico, tres formatos de resposta, sem custo) que ele
// nao servia so a midia paga.
@Injectable()
export class AdapterRegistry {
  private readonly adapters = new Map<string, SourceAdapter>();

  constructor(
    fake: FakeSourceAdapter,
    metaAds: MetaAdsSourceAdapter,
    googleAds: GoogleAdsSourceAdapter,
    instagram: InstagramSourceAdapter,
  ) {
    for (const adapter of [fake, metaAds, googleAds, instagram]) {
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
