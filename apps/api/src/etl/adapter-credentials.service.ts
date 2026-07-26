import { Injectable } from '@nestjs/common';
import { DataSourceConnectionsService } from '../data-sources/data-source-connections.service';
import type { DataSourceProvider } from '../data-sources/providers';

// Fonte de dados conectada mas sem token utilizavel. Nome proprio de proposito:
// o `sanitizeReason` do runner libera mensagens NOSSAS (sem conteudo de
// terceiro), entao o motivo chega ao usuario dizendo o que fazer — reconectar —
// em vez de "falha inesperada na ingestao".
export class MissingCredentialError extends Error {
  constructor(provider: string) {
    super(`sem conexao ativa de ${provider} para este tenant`);
    this.name = 'MissingCredentialError';
  }
}

// Canal de credencial que o adapter recebe pronto (F2-T3). O `tenantId` NAO
// esta aqui: o EtlRunnerService fecha este objeto sobre o tenant do job, entao
// um adapter nao tem como pedir o token de outro tenant — o isolamento e a
// forma do tipo, nao um WHERE que alguem pode esquecer.
export interface AdapterCredentials {
  accessToken(provider: DataSourceProvider): Promise<string>;
}

// Resolve o token da conexao do tenant para um provider (F2-T3). Fica no ETL,
// mas nao conhece o cofre: delega ao DataSourceConnectionsService (F2-T1), que
// segue sendo o unico lugar que decripta.
@Injectable()
export class AdapterCredentialsService {
  constructor(private readonly connections: DataSourceConnectionsService) {}

  async accessToken(
    tenantId: string,
    provider: DataSourceProvider,
  ): Promise<string> {
    const loaded = await this.connections.loadActiveByProvider(
      tenantId,
      provider,
    );
    if (!loaded) {
      throw new MissingCredentialError(provider);
    }
    return loaded.accessToken;
  }

  // Amarra o resolver ao tenant do job. E este metodo que faz o adapter
  // conseguir pedir SO o token do proprio tenant.
  forTenant(tenantId: string): AdapterCredentials {
    return {
      accessToken: (provider) => this.accessToken(tenantId, provider),
    };
  }
}
