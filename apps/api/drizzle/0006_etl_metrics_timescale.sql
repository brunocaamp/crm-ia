CREATE TYPE "public"."etl_job_status" AS ENUM('pending', 'running', 'succeeded', 'failed');--> statement-breakpoint
CREATE TABLE "etl_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"source" text NOT NULL,
	"account_id" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"window_end" timestamp with time zone NOT NULL,
	"granularity" text NOT NULL,
	"status" "etl_job_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"points_ingested" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"scheduled_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "etl_jobs_tenant_window_uq" UNIQUE("tenant_id","source","account_id","granularity","window_start","window_end")
);
--> statement-breakpoint
ALTER TABLE "etl_jobs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "metric_points" (
	"tenant_id" uuid NOT NULL,
	"source" text NOT NULL,
	"account_id" text NOT NULL,
	"metric" text NOT NULL,
	"value" double precision NOT NULL,
	"granularity" text NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"dimensions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"dimensions_hash" text NOT NULL,
	"ingested_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "metric_points" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "etl_jobs" ADD CONSTRAINT "etl_jobs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metric_points" ADD CONSTRAINT "metric_points_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- HYPERTABLE (TimescaleDB). Nao vem do schema Drizzle (drizzle-kit nao modela
-- hypertable) — mantido a mao aqui, mesmo procedimento do indice HNSW da 0004.
-- Particiona metric_points por `ts` em chunks de 7 dias. Precisa rodar com a
-- tabela ainda VAZIA e ANTES dos indices: o Timescale exige que todo indice
-- unico inclua a coluna de particionamento (por isso metric_points nao tem PK
-- sintetica e `ts` entra no indice de idempotencia abaixo).
SELECT create_hypertable('metric_points', 'ts', chunk_time_interval => INTERVAL '7 days', if_not_exists => TRUE);--> statement-breakpoint
CREATE INDEX "etl_jobs_tenant_status_idx" ON "etl_jobs" USING btree ("tenant_id","status");--> statement-breakpoint
-- IDEMPOTENCIA DA INGESTAO: a identidade de um ponto e (tenant, fonte, conta,
-- metrica, granularidade, dimensoes, instante). Reprocessar a mesma janela cai
-- neste indice e vira UPDATE (ON CONFLICT), nunca linha duplicada.
CREATE UNIQUE INDEX "metric_points_idem_uq" ON "metric_points" USING btree ("tenant_id","source","account_id","metric","granularity","dimensions_hash","ts");--> statement-breakpoint
CREATE INDEX "metric_points_tenant_source_ts_idx" ON "metric_points" USING btree ("tenant_id","source","metric","ts" DESC NULLS LAST);--> statement-breakpoint
-- GIN sobre as dimensoes: filtro/agrupamento por chave (campaign_id, query,
-- country...) sem precisar de coluna dedicada por fonte.
CREATE INDEX "metric_points_dimensions_gin" ON "metric_points" USING gin ("dimensions");--> statement-breakpoint
CREATE POLICY "etl_jobs_tenant_isolation" ON "etl_jobs" AS PERMISSIVE FOR ALL TO public USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);--> statement-breakpoint
-- RLS na hypertable-pai: o Timescale aplica a politica quando a consulta passa
-- por metric_points (que e o unico caminho do app — ninguem toca chunk direto).
CREATE POLICY "metric_points_tenant_isolation" ON "metric_points" AS PERMISSIVE FOR ALL TO public USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);--> statement-breakpoint
-- O app conecta como app_user (sujeito a RLS). O Timescale propaga o GRANT da
-- hypertable para os chunks criados depois.
GRANT SELECT, INSERT, UPDATE, DELETE ON "etl_jobs" TO "app_user";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "metric_points" TO "app_user";--> statement-breakpoint

-- 🔒 FECHA O BYPASS DE RLS PELOS CHUNKS.
-- O Postgres NAO ativa RLS nas tabelas-filhas: `relrowsecurity` do chunk e
-- false e a policy so e aplicada quando a consulta passa pela hypertable. Como
-- o Timescale copia o GRANT acima para cada chunk novo, `app_user` conseguiria
-- `SELECT * FROM _timescaledb_internal._hyper_N_M_chunk` e ler TODOS os
-- tenants. (Verificado neste banco antes do fix: a leitura direta devolvia a
-- linha; pela hypertable, zero.) Revogar USAGE no schema interno nao serve —
-- quebra tambem a consulta legitima pela hypertable, que referencia os chunks
-- no plano.
-- Solucao: um event trigger tira o ACL de app_user de todo chunk assim que ele
-- nasce. Isso NAO afeta a leitura/escrita pela hypertable — o Postgres nao
-- checa ACL de tabela-filha na expansao por heranca.
-- Nota: o Timescale cria o chunk internamente e o evento chega com o tag
-- `ALTER TABLE` (nao `CREATE TABLE`) — dai os dois tags no WHEN.
-- Nota de deploy: `CREATE EVENT TRIGGER` exige superusuario. A URL de owner
-- (MIGRATION_DATABASE_URL) precisa ter esse papel.
CREATE OR REPLACE FUNCTION "_crm_ia_revoke_chunk_access"() RETURNS event_trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE obj record;
BEGIN
  FOR obj IN SELECT * FROM pg_event_trigger_ddl_commands()
             WHERE object_type = 'table' AND schema_name = '_timescaledb_internal'
  LOOP
    EXECUTE format('REVOKE ALL ON %s FROM app_user', obj.object_identity);
  END LOOP;
END;
$fn$;--> statement-breakpoint
CREATE EVENT TRIGGER "crm_ia_revoke_chunk_access" ON ddl_command_end
  WHEN TAG IN ('CREATE TABLE', 'ALTER TABLE')
  EXECUTE FUNCTION "_crm_ia_revoke_chunk_access"();
