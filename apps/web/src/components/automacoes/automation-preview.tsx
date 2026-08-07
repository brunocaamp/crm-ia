'use client';

import { FlaskConical } from 'lucide-react';
import * as React from 'react';

import {
  describePreviewSummary,
  dispositionLabel,
  formatObserved,
  formatPreviewDay,
  type AutomationPreview as Preview,
  type PreviewState,
} from '@/lib/automation-preview-types';
import { Alert } from '@/components/ui/alert';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

interface AutomationPreviewProps {
  state: PreviewState | null;
  loading: boolean;
  headingId: string;
}

/**
 * Resultado do sandbox (F3-T7): o que a automacao TERIA feito.
 *
 * 🔴 A honestidade e o ponto da tela. Ausencia de dado nunca aparece como zero
 * (a coluna mostra "sem dado" com o motivo do executor); a ressalva de que os
 * numeros sao os de HOJE, e nao os do instante do disparo, anda junto do
 * resultado; e o que aparece como "teria executado" depende do degrau de HITL
 * vigente, que vem escrito.
 *
 * Sem microinteracao inventada (regra da F1-T7): o endpoint nao e streaming e
 * nao emite evento por disparo, entao o estado de espera e um indicador
 * generico, nunca "avaliando o dia 3 de 30...".
 */
export function AutomationPreviewPanel({
  state,
  loading,
  headingId,
}: AutomationPreviewProps) {
  if (loading) {
    return (
      <div role="status" className="text-sm text-muted-foreground">
        Simulando a automacao sobre o historico...
      </div>
    );
  }
  if (!state) {
    return null;
  }
  if (state.status === 'error') {
    return (
      <Alert variant="error" title="Nao foi possivel simular">
        <p>{state.message}</p>
      </Alert>
    );
  }
  if (state.status === 'invalid') {
    return (
      <Alert variant="error" title="Esta automacao nao pode ser simulada">
        <ul className="flex list-disc flex-col gap-1 pl-4">
          {state.errors.map((error) => (
            <li key={error}>{error}</li>
          ))}
        </ul>
      </Alert>
    );
  }

  return <PreviewResult preview={state.preview} headingId={headingId} />;
}

function PreviewResult({
  preview,
  headingId,
}: {
  preview: Preview;
  headingId: string;
}) {
  const acted = preview.timeline.filter((entry) => entry.outcome === 'would_act');
  const disposition = acted[0]?.action?.disposition ?? null;

  return (
    <section aria-labelledby={headingId}>
      <Card className="gap-4">
        <CardHeader>
          <h3
            id={headingId}
            className="flex items-center gap-2 font-heading text-base font-semibold text-foreground"
          >
            <FlaskConical className="size-4 text-primary" aria-hidden="true" />
            O que teria acontecido em {preview.window.days} dias
          </h3>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 text-sm">
          <p className="text-foreground">{describePreviewSummary(preview)}</p>

          {disposition ? (
            <p className="text-muted-foreground">
              Com a politica atual, cada acao{' '}
              <strong className="font-medium text-foreground">
                {dispositionLabel(disposition)}
              </strong>
              .
            </p>
          ) : null}

          {preview.trigger.truncated ? (
            <p className="text-xs text-muted-foreground">
              A cadencia do agendamento produz mais disparos do que cabe aqui:
              mostrando os {preview.trigger.simulated} mais recentes.
            </p>
          ) : null}

          {preview.timeline.length > 0 ? (
            <div className="max-h-96 overflow-y-auto rounded-md border border-border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead scope="col">Disparo</TableHead>
                    <TableHead scope="col">Valor</TableHead>
                    <TableHead scope="col">O que teria acontecido</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {preview.timeline.map((entry) => (
                    <TableRow key={entry.scheduledAt}>
                      <TableCell className="whitespace-nowrap text-muted-foreground">
                        {formatPreviewDay(entry.scheduledAt)}
                      </TableCell>
                      <TableCell
                        className={
                          entry.observedValue === null
                            ? 'whitespace-nowrap text-muted-foreground'
                            : 'whitespace-nowrap text-foreground'
                        }
                      >
                        {formatObserved(entry.observedValue)}
                      </TableCell>
                      <TableCell>
                        {entry.outcome === 'would_act' ? (
                          <span className="text-foreground">{entry.summary}</span>
                        ) : (
                          <span className="text-muted-foreground">
                            {entry.reason}
                          </span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          ) : null}

          {preview.killSwitch.stopped ? (
            <Alert variant="warning" title="Automacoes paradas neste workspace">
              <p>
                O kill switch esta ligado
                {preview.killSwitch.reason
                  ? `: ${preview.killSwitch.reason}`
                  : ''}
                . Nada roda enquanto ele estiver assim, mesmo com a automacao
                ativa.
              </p>
            </Alert>
          ) : null}

          {/* Avisos do numero (F2-T7) e ressalvas da simulacao andam JUNTO do
              resultado: sem eles a tela afirma com confianca demais. */}
          {preview.warnings.length > 0 ? (
            <Alert variant="warning" title="Sobre os numeros">
              <ul className="flex list-disc flex-col gap-1 pl-4">
                {preview.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </Alert>
          ) : null}

          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">
              Como ler esta simulacao ({preview.caveats.length} ressalvas)
            </summary>
            <ul className="mt-2 flex list-disc flex-col gap-1 pl-4">
              {preview.caveats.map((caveat) => (
                <li key={caveat}>{caveat}</li>
              ))}
            </ul>
          </details>
        </CardContent>
      </Card>
    </section>
  );
}
