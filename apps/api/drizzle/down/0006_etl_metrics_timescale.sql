-- Down de 0006_etl_metrics_timescale: derruba a serie de metricas e a fila de
-- jobs. DROP TABLE na hypertable leva junto os chunks, indices, politicas e
-- GRANTs; o enum e o event trigger precisam de DROP explicito.
DROP EVENT TRIGGER IF EXISTS "crm_ia_revoke_chunk_access";--> statement-breakpoint
DROP FUNCTION IF EXISTS "_crm_ia_revoke_chunk_access"();--> statement-breakpoint
DROP TABLE "metric_points";--> statement-breakpoint
DROP TABLE "etl_jobs";--> statement-breakpoint
DROP TYPE "public"."etl_job_status";
