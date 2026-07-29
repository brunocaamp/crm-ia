import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema';

// Transacao com contexto de tenant setado — o unico tipo que os repositorios
// devem aceitar. Fora de withTenant() nao existe acesso a dados.
export type TenantTx = Parameters<
  Parameters<NodePgDatabase<typeof schema>['transaction']>[0]
>[0];

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Conecta como app_user (sujeito a RLS). NUNCA trocar pela URL do owner:
// owner/superuser ignoram RLS e todo o isolamento evapora.
const appDatabaseUrl =
  process.env.APP_DATABASE_URL ??
  'postgresql://app_user:app-change-me@localhost:5432/crm_ia';

@Injectable()
export class TenantDbService implements OnModuleDestroy {
  private readonly pool: Pool;
  private readonly db: NodePgDatabase<typeof schema>;
  private queryCounter = 0;

  constructor() {
    this.pool = new Pool({ connectionString: appDatabaseUrl });
    this.db = drizzle(this.pool, { schema });
  }

  // Contador de transacoes abertas por withTenant — nao filtra nada, e so
  // observabilidade. Existe para o e2e de dashboards (F2-T8) provar "numero
  // controlado de queries" sem mockar Postgres: withTenant e o UNICO canal de
  // acesso a dado do projeto, entao contar chamadas a ele e contar idas reais
  // ao banco.
  get queryCount(): number {
    return this.queryCounter;
  }

  resetQueryCount(): void {
    this.queryCounter = 0;
  }

  // Unico caminho de leitura/escrita. Abre transacao, seta app.current_tenant
  // com is_local=true (morre no COMMIT/ROLLBACK — nao vaza para a proxima
  // conexao do pool) e executa fn dentro dela.
  async withTenant<T>(
    tenantId: string,
    fn: (tx: TenantTx) => Promise<T>,
  ): Promise<T> {
    if (!UUID_RE.test(tenantId)) {
      throw new Error(`tenantId invalido (esperado uuid): ${tenantId}`);
    }
    this.queryCounter++;
    return this.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('app.current_tenant', ${tenantId}, true)`,
      );
      return fn(tx);
    });
  }

  // Usado pelo /ready (health check): confirma que da pra abrir conexao e
  // rodar query como app_user. Nao precisa de tenant — e so um "estou vivo".
  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}
