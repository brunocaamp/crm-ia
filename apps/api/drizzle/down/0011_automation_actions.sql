-- Down de 0011_automation_actions: derruba a trilha de acoes + a config de
-- HITL + as notificacoes in-app. DROP TABLE leva junto indices, constraints,
-- politicas RLS e GRANTs. Nenhuma das tres e referenciada por outra tabela.
DROP TABLE "automation_actions";--> statement-breakpoint
DROP TABLE "automation_action_policies";--> statement-breakpoint
DROP TABLE "notifications";--> statement-breakpoint
DROP TYPE "public"."automation_action_status";
