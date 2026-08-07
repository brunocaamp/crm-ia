'use client';

import { Sparkles, Wand2 } from 'lucide-react';
import * as React from 'react';

import {
  parseFailureMessage,
  type ActivateAction,
  type AutomationParseState,
  type CreateAction,
  type CreatedAutomation,
  type ParseAction,
} from '@/lib/automation-types';
import type {
  PreviewAutomationAction,
  PreviewSpecAction,
  PreviewState,
} from '@/lib/automation-preview-types';
import { AutomationPreviewPanel } from '@/components/automacoes/automation-preview';
import { Alert } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

interface AutomationComposerProps {
  /** MANAGER+ pode ativar; senao a automacao fica como rascunho. */
  canActivate: boolean;
  // Acoes recebidas por prop (a pagina passa as Server Actions reais) — o
  // componente nao importa o modulo 'use server', ficando testavel em jsdom.
  parseAction: ParseAction;
  createAction: CreateAction;
  activateAction: ActivateAction;
  previewSpecAction: PreviewSpecAction;
  previewAutomationAction: PreviewAutomationAction;
}

/**
 * Compositor de automacoes em linguagem natural (F3-T4).
 *
 * 🔴 O fluxo inteiro e "traduzir -> CONFIRMAR -> (ativar)". A traducao e
 * read-only; nada e criado ate o usuario ler o resumo e clicar em confirmar; a
 * ativacao e um passo a mais, so para quem pode. Nenhuma automacao roda sem
 * confirmacao explicita.
 */
export function AutomationComposer({
  canActivate,
  parseAction,
  createAction,
  activateAction,
  previewSpecAction,
  previewAutomationAction,
}: AutomationComposerProps) {
  const [utterance, setUtterance] = React.useState('');
  const [parseState, setParseState] = React.useState<AutomationParseState | null>(null);
  const [name, setName] = React.useState('');
  const [created, setCreated] = React.useState<CreatedAutomation | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [preview, setPreview] = React.useState<PreviewState | null>(null);
  const [pending, setPending] = React.useState<
    'parse' | 'create' | 'activate' | 'preview' | null
  >(null);

  const canParse = utterance.trim().length >= 3 && pending === null;

  // 🔒 Simular NAO cria e NAO ativa: e leitura pura, e por isso pode acontecer
  // tanto antes de confirmar (spec ainda nao salva) quanto depois, sobre o
  // rascunho. Os dois caminhos caem no mesmo painel.
  async function runPreview(work: () => Promise<PreviewState>) {
    setPending('preview');
    setPreview(null);
    try {
      setPreview(await work());
    } finally {
      setPending(null);
    }
  }

  async function handleParse() {
    setPending('parse');
    setActionError(null);
    setCreated(null);
    setPreview(null);
    try {
      const result = await parseAction(utterance.trim());
      setParseState(result);
      if (result.status === 'parsed') {
        setName(result.suggestedName ?? '');
      }
    } finally {
      setPending(null);
    }
  }

  async function handleCreate(parsed: Extract<AutomationParseState, { status: 'parsed' }>) {
    setPending('create');
    setActionError(null);
    try {
      const result = await createAction({ name: name.trim() || 'Automacao', spec: parsed.spec });
      if (result.ok) {
        setCreated(result.automation);
      } else {
        setActionError(result.message);
      }
    } finally {
      setPending(null);
    }
  }

  async function handleActivate(id: string) {
    setPending('activate');
    setActionError(null);
    try {
      const result = await activateAction(id);
      if (result.ok) {
        setCreated(result.automation);
      } else {
        setActionError(result.message);
      }
    } finally {
      setPending(null);
    }
  }

  function reset() {
    setParseState(null);
    setCreated(null);
    setActionError(null);
    setPreview(null);
    setName('');
    setUtterance('');
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        <label htmlFor="automation-utterance" className="text-sm font-medium text-foreground">
          Descreva a automacao em uma frase
        </label>
        <Textarea
          id="automation-utterance"
          value={utterance}
          onChange={(event) => setUtterance(event.target.value)}
          rows={3}
          placeholder="Ex.: Monitore o CPL do Meta Ads diariamente e me avise no app se passar de R$ 50"
          disabled={pending !== null && pending !== 'parse'}
        />
        <div className="flex items-center gap-3">
          <Button onClick={handleParse} disabled={!canParse}>
            <Wand2 aria-hidden="true" />
            {pending === 'parse' ? 'Traduzindo...' : 'Traduzir automacao'}
          </Button>
          {parseState || created ? (
            <Button variant="ghost" size="sm" onClick={reset} disabled={pending !== null}>
              Recomecar
            </Button>
          ) : null}
        </div>
      </div>

      {pending === 'parse' ? (
        <div role="status" className="text-sm text-muted-foreground">
          Interpretando o pedido e montando a automacao...
        </div>
      ) : null}

      {/* Guardrail que disparou: o run rodou e parou no limite. Nao e erro. */}
      {parseState?.status === 'failed' ? (
        <Alert variant="warning" title="A traducao nao concluiu">
          <div className="flex flex-col items-start gap-3">
            <p>{parseFailureMessage(parseState.reason)}</p>
            <Button size="sm" variant="outline" onClick={handleParse} disabled={!canParse}>
              Tentar novamente
            </Button>
          </div>
        </Alert>
      ) : null}

      {parseState?.status === 'error' ? (
        <Alert variant="error" title="Nao foi possivel traduzir">
          <p>{parseState.message}</p>
        </Alert>
      ) : null}

      {/* Ambiguo: o parser PERGUNTA em vez de inventar. */}
      {parseState?.status === 'needs_clarification' ? (
        <Alert variant="info" title="Preciso de um detalhe">
          <p>{parseState.question}</p>
          <p className="mt-2 text-muted-foreground">
            Ajuste a frase acima com essa informacao e traduza de novo.
          </p>
        </Alert>
      ) : null}

      {/* Montou algo, mas nao passou na validacao (F3-T3). */}
      {parseState?.status === 'invalid' ? (
        <Alert variant="error" title="Nao consegui montar uma automacao valida">
          <ul className="flex list-disc flex-col gap-1 pl-4">
            {parseState.errors.map((error) => (
              <li key={error}>{error}</li>
            ))}
          </ul>
        </Alert>
      ) : null}

      {parseState?.status === 'parsed' && !created ? (
        <ConfirmationCard
          summary={parseState.summary}
          cached={parseState.cached}
          name={name}
          onNameChange={setName}
          onConfirm={() => handleCreate(parseState)}
          creating={pending === 'create'}
          onPreview={() => runPreview(() => previewSpecAction(parseState.spec))}
          previewing={pending === 'preview'}
          error={actionError}
        />
      ) : null}

      {created ? (
        <CreatedCard
          automation={created}
          canActivate={canActivate}
          onActivate={() => handleActivate(created.id)}
          activating={pending === 'activate'}
          onPreview={() =>
            runPreview(() => previewAutomationAction(created.id))
          }
          previewing={pending === 'preview'}
          error={actionError}
        />
      ) : null}

      <AutomationPreviewPanel
        state={preview}
        loading={pending === 'preview'}
        headingId="automation-preview-heading"
      />
    </div>
  );
}

function ConfirmationCard({
  summary,
  cached,
  name,
  onNameChange,
  onConfirm,
  creating,
  onPreview,
  previewing,
  error,
}: {
  summary: string;
  cached: boolean;
  name: string;
  onNameChange: (value: string) => void;
  onConfirm: () => void;
  creating: boolean;
  onPreview: () => void;
  previewing: boolean;
  error: string | null;
}) {
  const headingId = 'automation-confirm-heading';
  return (
    <section aria-labelledby={headingId}>
      <Card className="gap-4 border-primary/30">
        <CardHeader>
          <h3
            id={headingId}
            className="flex items-center gap-2 font-heading text-base font-semibold text-foreground"
          >
            <Sparkles className="size-4 text-primary" aria-hidden="true" />
            Confira antes de criar
          </h3>
        </CardHeader>
        <CardContent className="flex flex-col gap-4 text-sm">
          {/* 🔴 Este resumo e renderizado DETERMINISTICAMENTE a partir da spec
              validada (nao do LLM): descreve exatamente o que a automacao fara. */}
          <p className="text-foreground">{summary}</p>
          {cached ? (
            <p className="text-xs text-muted-foreground">
              Traducao reaproveitada de um pedido recente.
            </p>
          ) : null}

          <div className="flex flex-col gap-2">
            <label htmlFor="automation-name" className="text-sm font-medium text-foreground">
              Nome da automacao
            </label>
            <Input
              id="automation-name"
              value={name}
              onChange={(event) => onNameChange(event.target.value)}
              placeholder="Ex.: CPL alto no Meta"
            />
          </div>

          {error ? (
            <Alert variant="error" title="Nao foi possivel criar">
              <p>{error}</p>
            </Alert>
          ) : null}

          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={onConfirm} disabled={creating || previewing}>
              {creating ? 'Criando...' : 'Confirmar e criar rascunho'}
            </Button>
            {/* Simular e leitura: nao cria nem ativa nada. */}
            <Button
              variant="outline"
              onClick={onPreview}
              disabled={creating || previewing}
            >
              {previewing ? 'Simulando...' : 'Ver o que teria acontecido'}
            </Button>
            <span className="text-xs text-muted-foreground">
              Cria como rascunho — nada roda ate voce ativar.
            </span>
          </div>
        </CardContent>
      </Card>
    </section>
  );
}

function CreatedCard({
  automation,
  canActivate,
  onActivate,
  activating,
  onPreview,
  previewing,
  error,
}: {
  automation: CreatedAutomation;
  canActivate: boolean;
  onActivate: () => void;
  activating: boolean;
  onPreview: () => void;
  previewing: boolean;
  error: string | null;
}) {
  const isActive = automation.status === 'active';
  return (
    <Alert
      variant={isActive ? 'success' : 'info'}
      title={isActive ? 'Automacao ativada' : 'Rascunho criado'}
    >
      <div className="flex flex-col items-start gap-3">
        <p>
          {isActive
            ? `"${automation.name}" esta ativa e sera avaliada conforme o agendamento.`
            : `"${automation.name}" foi criada como rascunho.`}
        </p>

        {/* 🔴 O passo que o card F3-T7 existe para dar: conferir o que ela
            teria feito ANTES de ativar. Fica ao lado do botao de ativar,
            disponivel inclusive para quem nao pode ativar — olhar nao e
            autorizar, e quem compoe precisa poder conferir antes de pedir. */}
        <div className="flex flex-wrap items-center gap-3">
          {!isActive && canActivate ? (
            <Button
              size="sm"
              onClick={onActivate}
              disabled={activating || previewing}
            >
              {activating ? 'Ativando...' : 'Ativar agora'}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            onClick={onPreview}
            disabled={activating || previewing}
          >
            {previewing ? 'Simulando...' : 'Ver o que teria acontecido'}
          </Button>
        </div>

        {!isActive && !canActivate ? (
          <p className="text-muted-foreground">
            Pode ser ativada por um gestor da equipe.
          </p>
        ) : null}

        {error ? <p className="text-destructive">{error}</p> : null}
      </div>
    </Alert>
  );
}
