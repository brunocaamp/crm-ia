-- Down de 0007_project_metric_sources: derruba o vinculo projeto -> series.
-- DROP TABLE leva junto indice, politica e GRANT. Nada de metrica e perdido —
-- os pontos vivem em `metric_points` e nao referenciam esta tabela.
DROP TABLE "project_metric_sources";
