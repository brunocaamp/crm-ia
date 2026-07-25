import { Injectable, NotFoundException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { dataSourceConnections, dataSourceCredentials } from '../db/schema';
import { TenantDbService } from '../db/tenant-db.service';
import { TokenCipherService } from './token-cipher.service';
import type { DataSourceProvider } from './providers';

type ConnectionRow = typeof dataSourceConnections.$inferSelect;

export interface ConnectionUpsert {
  provider: DataSourceProvider;
  externalAccountId: string | null;
  externalAccountName: string | null;
  scopes: string | null;
  tokenExpiresAt: Date | null;
  refreshAt: Date | null;
  createdBy: string | null;
}

export interface SecretMaterial {
  accessToken: string;
  refreshToken: string | null;
}

export interface LoadedForRefresh {
  connection: ConnectionRow;
  accessToken: string;
  refreshToken: string | null;
}

// Camada de dados das conexoes (F2-T1). TODO metodo recebe o tenantId EXPLICITO
// — este servico roda tanto no request (controller passa o tenant do contexto)
// quanto no worker de refresh (tenant vem do ZSET). Por isso nunca le contexto
// ambiente: o chamador e sempre a fonte do tenant. RLS e a segunda camada.
@Injectable()
export class DataSourceConnectionsService {
  constructor(
    private readonly tenantDb: TenantDbService,
    private readonly cipher: TokenCipherService,
  ) {}

  // Lista conexoes do tenant. A tabela de conexoes nao tem colunas de token
  // (o cofre e separado), entao isto nunca vaza segredo.
  async list(tenantId: string): Promise<ConnectionRow[]> {
    return this.tenantDb.withTenant(tenantId, (tx) =>
      tx.select().from(dataSourceConnections),
    );
  }

  async findOne(tenantId: string, id: string): Promise<ConnectionRow> {
    const [row] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .select()
        .from(dataSourceConnections)
        .where(
          and(
            eq(dataSourceConnections.id, id),
            eq(dataSourceConnections.tenantId, tenantId),
          ),
        ),
    );
    if (!row) {
      throw new NotFoundException('Conexao nao encontrada');
    }
    return row;
  }

  // Remove a conexao (o cofre cai por cascade). Retorna a linha removida para o
  // chamador desagendar o refresh. NotFound se nao existir no tenant.
  async remove(tenantId: string, id: string): Promise<ConnectionRow> {
    const [deleted] = await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .delete(dataSourceConnections)
        .where(
          and(
            eq(dataSourceConnections.id, id),
            eq(dataSourceConnections.tenantId, tenantId),
          ),
        )
        .returning(),
    );
    if (!deleted) {
      throw new NotFoundException('Conexao nao encontrada');
    }
    return deleted;
  }

  // Grava a conexao + o cofre numa transacao. Reconectar a MESMA conta
  // (mesmo provider+external_account_id) atualiza a linha existente; conta nova
  // insere. Tokens sempre passam pelo cipher — nunca texto em repouso.
  async upsertConnection(
    tenantId: string,
    data: ConnectionUpsert,
    secret: SecretMaterial,
  ): Promise<ConnectionRow> {
    const accessEnc = this.cipher.encrypt(secret.accessToken);
    const refreshEnc = secret.refreshToken
      ? this.cipher.encrypt(secret.refreshToken)
      : null;

    return this.tenantDb.withTenant(tenantId, async (tx) => {
      const existing = data.externalAccountId
        ? (
            await tx
              .select({ id: dataSourceConnections.id })
              .from(dataSourceConnections)
              .where(
                and(
                  eq(dataSourceConnections.tenantId, tenantId),
                  eq(dataSourceConnections.provider, data.provider),
                  eq(
                    dataSourceConnections.externalAccountId,
                    data.externalAccountId,
                  ),
                ),
              )
          )[0]
        : undefined;

      const values = {
        tenantId,
        provider: data.provider,
        status: 'active' as const,
        externalAccountId: data.externalAccountId,
        externalAccountName: data.externalAccountName,
        scopes: data.scopes,
        tokenExpiresAt: data.tokenExpiresAt,
        refreshAt: data.refreshAt,
        lastRefreshedAt: new Date(),
        lastError: null,
        createdBy: data.createdBy,
      };

      const connection = existing
        ? (
            await tx
              .update(dataSourceConnections)
              .set({ ...values, updatedAt: new Date() })
              .where(eq(dataSourceConnections.id, existing.id))
              .returning()
          )[0]
        : (
            await tx.insert(dataSourceConnections).values(values).returning()
          )[0];

      await tx
        .insert(dataSourceCredentials)
        .values({
          tenantId,
          connectionId: connection.id,
          accessTokenEnc: accessEnc.enc,
          refreshTokenEnc: refreshEnc?.enc ?? null,
          keyVersion: accessEnc.keyVersion,
        })
        .onConflictDoUpdate({
          target: dataSourceCredentials.connectionId,
          set: {
            accessTokenEnc: accessEnc.enc,
            refreshTokenEnc: refreshEnc?.enc ?? null,
            keyVersion: accessEnc.keyVersion,
            updatedAt: new Date(),
          },
        });

      return connection;
    });
  }

  // Carrega a conexao + decripta o material de token para o worker de refresh.
  // null se a conexao/cofre nao existir (foi removida entre agendar e rodar).
  async loadForRefresh(
    tenantId: string,
    connectionId: string,
  ): Promise<LoadedForRefresh | null> {
    return this.tenantDb.withTenant(tenantId, async (tx) => {
      const [connection] = await tx
        .select()
        .from(dataSourceConnections)
        .where(
          and(
            eq(dataSourceConnections.id, connectionId),
            eq(dataSourceConnections.tenantId, tenantId),
          ),
        );
      if (!connection) {
        return null;
      }
      const [cred] = await tx
        .select()
        .from(dataSourceCredentials)
        .where(eq(dataSourceCredentials.connectionId, connectionId));
      if (!cred) {
        return null;
      }
      return {
        connection,
        accessToken: this.cipher.decrypt(cred.accessTokenEnc, cred.keyVersion),
        refreshToken: cred.refreshTokenEnc
          ? this.cipher.decrypt(cred.refreshTokenEnc, cred.keyVersion)
          : null,
      };
    });
  }

  // Persiste o resultado de um refresh bem-sucedido (novo token + nova janela).
  async applyRefreshResult(
    tenantId: string,
    connectionId: string,
    secret: SecretMaterial,
    windows: { tokenExpiresAt: Date | null; refreshAt: Date | null },
  ): Promise<void> {
    const accessEnc = this.cipher.encrypt(secret.accessToken);
    const refreshEnc = secret.refreshToken
      ? this.cipher.encrypt(secret.refreshToken)
      : null;

    await this.tenantDb.withTenant(tenantId, async (tx) => {
      await tx
        .update(dataSourceCredentials)
        .set({
          accessTokenEnc: accessEnc.enc,
          refreshTokenEnc: refreshEnc?.enc ?? null,
          keyVersion: accessEnc.keyVersion,
          updatedAt: new Date(),
        })
        .where(eq(dataSourceCredentials.connectionId, connectionId));
      await tx
        .update(dataSourceConnections)
        .set({
          status: 'active',
          tokenExpiresAt: windows.tokenExpiresAt,
          refreshAt: windows.refreshAt,
          lastRefreshedAt: new Date(),
          lastError: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(dataSourceConnections.id, connectionId),
            eq(dataSourceConnections.tenantId, tenantId),
          ),
        );
    });
  }

  // Marca a conexao como quebrada (status=error) com motivo sanitizado.
  async markBroken(
    tenantId: string,
    connectionId: string,
    reason: string,
  ): Promise<void> {
    await this.tenantDb.withTenant(tenantId, (tx) =>
      tx
        .update(dataSourceConnections)
        .set({ status: 'error', lastError: reason, updatedAt: new Date() })
        .where(
          and(
            eq(dataSourceConnections.id, connectionId),
            eq(dataSourceConnections.tenantId, tenantId),
          ),
        ),
    );
  }
}
