CREATE TYPE "public"."data_source_provider" AS ENUM('meta_ads', 'google_ads', 'instagram_insights', 'gsc');--> statement-breakpoint
CREATE TYPE "public"."data_source_status" AS ENUM('pending', 'active', 'expired', 'error', 'revoked');--> statement-breakpoint
CREATE TABLE "data_source_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"provider" "data_source_provider" NOT NULL,
	"status" "data_source_status" DEFAULT 'pending' NOT NULL,
	"external_account_id" text,
	"external_account_name" text,
	"scopes" text,
	"token_expires_at" timestamp with time zone,
	"refresh_at" timestamp with time zone,
	"last_refreshed_at" timestamp with time zone,
	"last_error" text,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_source_connections_tenant_provider_account_uq" UNIQUE("tenant_id","provider","external_account_id")
);
--> statement-breakpoint
ALTER TABLE "data_source_connections" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "data_source_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"access_token_enc" text NOT NULL,
	"refresh_token_enc" text,
	"key_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "data_source_credentials_connection_uq" UNIQUE("connection_id")
);
--> statement-breakpoint
ALTER TABLE "data_source_credentials" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "data_source_connections" ADD CONSTRAINT "data_source_connections_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_source_connections" ADD CONSTRAINT "data_source_connections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_source_credentials" ADD CONSTRAINT "data_source_credentials_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "data_source_credentials" ADD CONSTRAINT "data_source_credentials_connection_id_data_source_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."data_source_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "data_source_connections_tenant_isolation" ON "data_source_connections" AS PERMISSIVE FOR ALL TO public USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);--> statement-breakpoint
CREATE POLICY "data_source_credentials_tenant_isolation" ON "data_source_credentials" AS PERMISSIVE FOR ALL TO public USING (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid);--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "data_source_connections" TO "app_user";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON "data_source_credentials" TO "app_user";
