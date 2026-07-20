-- Down de 0004_memory_rag: derruba as tabelas de memoria. Politicas, GRANTs e
-- o indice HNSW caem junto com as tabelas.
DROP TABLE "memories";--> statement-breakpoint
DROP TABLE "memory_consent";
