ALTER TABLE "users" ADD COLUMN "password_hash" text NOT NULL;--> statement-breakpoint
CREATE POLICY "memberships_insert_self_service" ON "memberships" AS PERMISSIVE FOR INSERT TO public WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid
        AND role_id = (SELECT id FROM roles WHERE slug = 'member'));--> statement-breakpoint
CREATE POLICY "users_insert_self_service" ON "users" AS PERMISSIVE FOR INSERT TO public WITH CHECK (true);--> statement-breakpoint
GRANT INSERT ON "users" TO "app_user";--> statement-breakpoint
GRANT INSERT ON "memberships" TO "app_user";