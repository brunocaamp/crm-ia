-- Down de 0010_automation_runs: derruba o ledger de execucoes e o kill switch
-- por tenant + os enums novos. DROP TABLE leva junto indices, constraints,
-- politicas RLS e GRANTs. Nenhuma das duas e referenciada por outra tabela.
DROP TABLE "automation_runs";--> statement-breakpoint
DROP TABLE "automation_kill_switch";--> statement-breakpoint
DROP TYPE "public"."automation_run_status";--> statement-breakpoint
DROP TYPE "public"."automation_trigger_kind";
