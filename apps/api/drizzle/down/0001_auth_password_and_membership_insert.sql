-- Down de 0001_auth_password_and_membership_insert: reverte na ordem inversa.
REVOKE INSERT ON "memberships" FROM "app_user";--> statement-breakpoint
REVOKE INSERT ON "users" FROM "app_user";--> statement-breakpoint
DROP POLICY "users_insert_self_service" ON "users";--> statement-breakpoint
DROP POLICY "memberships_insert_self_service" ON "memberships";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "password_hash";
