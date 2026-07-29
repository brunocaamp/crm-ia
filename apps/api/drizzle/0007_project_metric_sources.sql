-- Vinculo projeto -> series de metricas (F2-T7). A camada semantica resolve o
-- escopo de um projeto por (source, account_id), que e a mesma chave que
-- `metric_points` usa — por isso o vinculo mora aqui e nao como coluna na
-- hypertable (ver o comentario em src/db/schema/metric-scopes.ts).
CREATE TABLE "project_metric_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"source" text NOT NULL,
	"account_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_metric_sources_uq" UNIQUE("tenant_id","project_id","source","account_id")
);
--> statement-breakpoint
ALTER TABLE "project_metric_sources" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "project_metric_sources" ADD CONSTRAINT "project_metric_sources_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_metric_sources" ADD CONSTRAINT "project_metric_sources_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_metric_sources_project_idx" ON "project_metric_sources" USING btree ("tenant_id","project_id");--> statement-breakpoint
CREATE POLICY "project_metric_sources_tenant_isolation" ON "project_metric_sources" AS PERMISSIVE FOR ALL TO public USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);--> statement-breakpoint
-- O app conecta como app_user (sujeito a RLS). Sem este GRANT explicito a
-- tabela fica invisivel para a aplicacao.
GRANT SELECT, INSERT, UPDATE, DELETE ON "project_metric_sources" TO "app_user";