-- Down de 0009_automations: derruba as automações e seu histórico de versões
-- + o enum de status. DROP TABLE leva junto índices, constraints, políticas RLS
-- e GRANTs. A ordem respeita a FK: automation_versions -> automations.
DROP TABLE "automation_versions";--> statement-breakpoint
DROP TABLE "automations";--> statement-breakpoint
DROP TYPE "public"."automation_status";
