'use client';

import { Sparkles, X } from 'lucide-react';
import * as React from 'react';

import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { confidenceLabel, explainFailureMessage, type ExplainRunState } from '@/lib/explain-types';

/** `loading` e um estado da TELA, nao um desfecho do run — dai a uniao. */
export type ExplainState = { kind: 'loading' } | ExplainRunState;

interface MetricExplanationProps {
  /** Alvo de `aria-controls` do botao que abriu este card. */
  id: string;
  metricLabel: string;
  channelLabel: string;
  state: ExplainState;
  onRetry: () => void;
  onClose: () => void;
}

/**
 * O card de explicacao (F2-T12): o que o agente `explain_metric` (F2-T11)
 * respondeu sobre UM numero do dashboard.
 *
 * Recebe o estado pronto e so renderiza — quem chama o agente e a secao do
 * canal. Assim os quatro estados (investigando / explicacao / guardrail / erro)
 * sao testaveis um a um, sem Server Action no meio.
 */
export function MetricExplanation({
  id,
  metricLabel,
  channelLabel,
  state,
  onRetry,
  onClose,
}: MetricExplanationProps) {
  const headingId = `${id}-heading`;
  const ref = React.useRef<HTMLElement>(null);

  // Foco vai para o card quando ele abre: sem isso, quem navega por teclado
  // clica em "Explicar" e o conteudo novo nasce fora do caminho do foco. Roda
  // so na montagem — mudar de estado (investigando -> pronto) nao rouba foco.
  React.useEffect(() => {
    ref.current?.focus();
  }, []);

  return (
    // `section` com nome acessivel = landmark `region`: quem usa leitor de
    // tela chega ate aqui pela lista de regioes, sem varrer a pagina.
    <section id={id} aria-labelledby={headingId} tabIndex={-1} ref={ref} className="outline-none">
      <Card className="gap-4 border-primary/30">
        <CardHeader className="flex-row items-start justify-between gap-3">
          <h4
            id={headingId}
            className="flex items-center gap-2 font-heading text-base font-semibold text-foreground"
          >
            <Sparkles className="size-4 text-primary" aria-hidden="true" />
            Explicacao de {metricLabel} em {channelLabel}
          </h4>
          <Button
            size="icon-sm"
            variant="ghost"
            onClick={onClose}
            aria-label={`Fechar explicacao de ${metricLabel} em ${channelLabel}`}
          >
            <X aria-hidden="true" />
          </Button>
        </CardHeader>

        <CardContent className="flex flex-col gap-4 text-sm">
          {state.kind === 'loading' ? <Investigating /> : null}

          {state.kind === 'failed' ? (
            // Guardrail que dispara NAO e erro de sistema: o run rodou e parou no
            // limite. O motivo e a unica informacao acionavel.
            <Alert variant="warning" title="A investigacao nao concluiu">
              <div className="flex flex-col items-start gap-3">
                <p>{explainFailureMessage(state.reason)}</p>
                <Button size="sm" variant="outline" onClick={onRetry}>
                  Tentar novamente
                </Button>
              </div>
            </Alert>
          ) : null}

          {state.kind === 'error' ? (
            <Alert variant="error" title="Nao foi possivel explicar este numero">
              <div className="flex flex-col items-start gap-3">
                <p>{state.message}</p>
                <Button size="sm" variant="outline" onClick={onRetry}>
                  Tentar novamente
                </Button>
              </div>
            </Alert>
          ) : null}

          {state.kind === 'ok' ? <Explanation state={state} /> : null}
        </CardContent>
      </Card>
    </section>
  );
}

/**
 * Microinteracao honesta: o endpoint de run NAO e streaming e nao emite evento
 * por ferramenta, entao a tela nao inventa "consultando campanhas...". Mostra
 * que ha trabalho acontecendo e quanto custa esperar — mesma regra do ToolHint
 * do chat (F1-T7).
 */
function Investigating() {
  return (
    <div role="status" className="flex flex-col gap-2">
      <span className="flex items-center gap-2 font-medium text-foreground">
        <span className="flex gap-1" aria-hidden="true">
          <Dot delay="0ms" />
          <Dot delay="150ms" />
          <Dot delay="300ms" />
        </span>
        Investigando os numeros...
      </span>
      <span className="text-muted-foreground">
        O agente esta consultando as metricas do periodo. Leva alguns segundos.
      </span>
    </div>
  );
}

function Dot({ delay }: { delay: string }) {
  return (
    <span
      className="size-1.5 animate-pulse rounded-full bg-primary"
      style={{ animationDelay: delay }}
    />
  );
}

function Explanation({ state }: { state: Extract<ExplainRunState, { kind: 'ok' }> }) {
  const { explanation, cached } = state;

  return (
    <div className="flex flex-col gap-4">
      <p className="text-foreground">{explanation.summary}</p>

      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="rounded-full bg-muted px-2 py-0.5 font-medium">
          {confidenceLabel(explanation.confidence)}
        </span>
        {explanation.sources.length > 0 ? (
          <span>Fontes: {explanation.sources.join(', ')}</span>
        ) : null}
        {/* Cache do run (F2-T11): reabrir o mesmo card nao custa de novo.
            Esconder isso faria a latencia parecer inconsistente. */}
        {cached ? <span>Resposta reaproveitada de uma consulta recente.</span> : null}
      </div>

      {explanation.factors.length > 0 ? (
        <div className="flex flex-col gap-2">
          <h5 className="text-sm font-semibold text-foreground">O que puxou o numero</h5>
          <ul className="flex flex-col gap-2">
            {explanation.factors.map((factor) => (
              <li
                key={`${factor.dimension}:${factor.entity}:${factor.evidence}`}
                className="rounded-md border border-border bg-muted/40 px-3 py-2"
              >
                <span className="flex flex-wrap items-center gap-2">
                  {/* `entity` e ID, nunca nome: nome de campanha nao e ingerido
                      de proposito (F2-T3/FUP-3). Escrever "campanha X" aqui
                      seria inventar. */}
                  <span className="font-medium text-foreground">
                    {factor.dimension} {factor.entity}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {factor.direction === 'increase' ? 'empurrou para cima' : 'puxou para baixo'}
                  </span>
                </span>
                <span className="block text-muted-foreground">{factor.evidence}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* As ressalvas da camada semantica andam JUNTO do resumo, nunca
          escondidas: sao a camada de honestidade do numero (F2-T7). */}
      {explanation.caveats.length > 0 ? (
        <Alert variant="warning" title="Ressalvas destes numeros">
          <ul className="flex list-disc flex-col gap-1 pl-4">
            {explanation.caveats.map((caveat) => (
              <li key={caveat}>{caveat}</li>
            ))}
          </ul>
        </Alert>
      ) : null}
    </div>
  );
}
