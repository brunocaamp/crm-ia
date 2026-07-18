-- Down de 0002: reverte o catalogo de papeis ao estado da F0-T3
-- (admin/manager/member) e a policy self-service de volta para 'member'.
ALTER POLICY "memberships_insert_self_service" ON "memberships" TO public WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid
        AND role_id = (SELECT id FROM roles WHERE slug = 'member'));--> statement-breakpoint
DELETE FROM "roles" WHERE "slug" = 'operator';--> statement-breakpoint
UPDATE "roles" SET "slug" = 'member', "name" = 'Member' WHERE "slug" = 'user';--> statement-breakpoint
UPDATE "roles" SET "name" = 'Manager' WHERE "slug" = 'manager';
