import { Injectable } from '@nestjs/common';
import type { SourceAdapter } from './adapter.interface';
import { FakeSourceAdapter } from './adapters/fake.adapter';
import { GoogleAdsSourceAdapter } from './adapters/google-ads/google-ads.adapter';
import { GscSourceAdapter } from './adapters/gsc/gsc.adapter';
import { InstagramSourceAdapter } from './adapters/instagram/instagram.adapter';
import { MetaAdsSourceAdapter } from './adapters/meta-ads/meta-ads.adapter';

// Catalogo dos adapters disponiveis (F2-T2). E o unico lugar que precisa mudar
// para uma fonte nova entrar no framework — nem controller, nem worker, nem
// migration sabem que adapters existem.
//
// `fake` (exemplo do framework) + as QUATRO fontes reais: `meta_ads` (F2-T3),
// `google_ads` (F2-T4), `instagram_insights` (F2-T5) e `gsc` (F2-T6) — os mesmos
// quatro providers que a F2-T1 abriu para conexao.
//
// Nenhuma delas exigiu migration ou tocou sink/scheduler/controller, e cada uma
// esticou o contrato numa direcao diferente: o Google (POST+GAQL+micros) mostrou
// que ele nao servia so ao Meta, o Instagram (organico, tres formatos de
// resposta) que nao servia so a midia paga, e o GSC (defasagem de dias) que ele
// aguenta ate uma fonte que so fecha o passado depois.
@Injectable()
export class AdapterRegistry {
  private readonly adapters = new Map<string, SourceAdapter>();

  constructor(
    fake: FakeSourceAdapter,
    metaAds: MetaAdsSourceAdapter,
    googleAds: GoogleAdsSourceAdapter,
    instagram: InstagramSourceAdapter,
    gsc: GscSourceAdapter,
  ) {
    for (const adapter of [fake, metaAds, googleAds, instagram, gsc]) {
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
