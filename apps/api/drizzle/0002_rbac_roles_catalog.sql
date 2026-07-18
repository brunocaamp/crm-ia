-- Finaliza o catalogo de papeis para os 4 da hierarquia RBAC:
-- admin > manager > operator > user. Renomeia 'member' (F0-T3) para 'user'
-- e adiciona 'operator'. Nomes de exibicao em PT-BR (so rotulos; o codigo usa slugs).
UPDATE "roles" SET "name" = 'Gestor' WHERE "slug" = 'manager';--> statement-breakpoint
UPDATE "roles" SET "slug" = 'user', "name" = 'Usuário' WHERE "slug" = 'member';--> statement-breakpoint
INSERT INTO "roles" ("slug", "name") VALUES ('operator', 'Operador');--> statement-breakpoint
ALTER POLICY "memberships_insert_self_service" ON "memberships" TO public WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant', true), '')::uuid
        AND role_id = (SELECT id FROM roles WHERE slug = 'user'));
