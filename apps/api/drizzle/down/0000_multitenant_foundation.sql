-- Down de 0000_multitenant_foundation: derruba tudo na ordem inversa das FKs.
-- Politicas, GRANTs e seed caem junto com as tabelas — exceto a politica de
-- users, que depende de memberships (subquery) e precisa cair antes.
DROP POLICY "users_visible_via_membership" ON "users";--> statement-breakpoint
DROP TABLE "projects";--> statement-breakpoint
DROP TABLE "memberships";--> statement-breakpoint
DROP TABLE "roles";--> statement-breakpoint
DROP TABLE "users";--> statement-breakpoint
DROP TABLE "tenants";
