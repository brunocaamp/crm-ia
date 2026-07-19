-- Down de 0003_chat_persistence: derruba tudo na ordem inversa das FKs.
-- Politicas e GRANTs caem junto com as tabelas.
DROP TABLE "messages";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "folder_id";--> statement-breakpoint
DROP TABLE "conversations";--> statement-breakpoint
DROP TABLE "folders";--> statement-breakpoint
DROP TYPE "public"."message_role";
