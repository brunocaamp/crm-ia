import { AutomationComposer } from '@/components/automacoes/automation-composer';
import {
  activateAutomationAction,
  createAutomationAction,
  parseAutomationAction,
  previewAutomationAction,
  previewAutomationSpecAction,
} from '@/lib/automation-actions';
import { verifySession } from '@/lib/dal';
import { roleSatisfies, Role } from '@/lib/rbac';

// Server Component do modulo de automacoes (F3-T4). O papel da sessao decide se
// o usuario pode ATIVAR (MANAGER+) — o backend continua a fonte de verdade
// (@Roles); aqui e so a UI. A rota inteira ja e operator+ (NAV_ITEMS), entao
// quem chega pode ao menos traduzir e criar rascunho.
export default async function AutomacoesPage() {
  const session = await verifySession();
  const canActivate = roleSatisfies(session.role, Role.MANAGER);

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 p-6">
      <header className="flex flex-col gap-1">
        <h1 className="font-heading text-2xl font-semibold text-foreground">Automacoes</h1>
        <p className="text-sm text-muted-foreground">
          Descreva o que voce quer monitorar em linguagem natural. Vou traduzir para uma automacao,
          mostrar exatamente o que ela fara, simular sobre o seu historico e criar so depois da sua
          confirmacao.
        </p>
      </header>

      <AutomationComposer
        canActivate={canActivate}
        parseAction={parseAutomationAction}
        createAction={createAutomationAction}
        activateAction={activateAutomationAction}
        previewSpecAction={previewAutomationSpecAction}
        previewAutomationAction={previewAutomationAction}
      />
    </div>
  );
}
