-- Down de 0008_kanban: derruba o Kanban (boards, colunas, cards) e o enum de
-- prioridade. DROP TABLE leva junto indices, politicas RLS e GRANTs. A ordem
-- respeita as FKs: cards -> board_columns -> boards. Nada fora do Kanban
-- referencia estas tabelas.
DROP TABLE "cards";--> statement-breakpoint
DROP TABLE "board_columns";--> statement-breakpoint
DROP TABLE "boards";--> statement-breakpoint
DROP TYPE "public"."kanban_card_priority";
