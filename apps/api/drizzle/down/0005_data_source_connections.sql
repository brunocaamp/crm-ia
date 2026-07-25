-- Down de 0005_data_source_connections: derruba o cofre e as conexoes. Politicas
-- e GRANTs caem com as tabelas; os enums precisam de DROP TYPE explicito.
DROP TABLE "data_source_credentials";--> statement-breakpoint
DROP TABLE "data_source_connections";--> statement-breakpoint
DROP TYPE "public"."data_source_status";--> statement-breakpoint
DROP TYPE "public"."data_source_provider";
