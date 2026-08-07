import type {
  AutomationActionOutcome,
  AutomationActionRequest,
  AutomationActionSink,
} from './automation-action.sink';

/**
 * 🔒 Sink de ações do SANDBOX (F3-T7) — o ponto que o `CLAUDE.md` marca como
 * parada obrigatória para revisão humana.
 *
 * 🔴 A inocuidade aqui é ESTRUTURAL, não uma flag: esta classe **não tem
 * construtor**. Não recebe `EventPublisher`, nem `EMAIL_SENDER`, nem
 * `CardsService`, nem `NotificationsService`, nem `TenantDbService`. Não existe
 * caminho de código daqui até um e-mail enviado, um card criado, uma linha em
 * `automation_actions` ou um envelope no bus — não porque escolhemos não
 * chamar, mas porque as dependências que fariam isso não estão presentes.
 * Revisar este arquivo é revisar a lista de dependências dele, e ela é vazia.
 *
 * O contrato é o MESMO do sink real (`AutomationActionSink`), então o executor
 * compartilhado não sabe que está num dry-run: o pedido que chega aqui é o
 * mesmo objeto que chegaria ao `EventAutomationActionSink`, com o mesmo texto
 * determinístico.
 *
 * 🔒 Instância POR PREVIEW, nunca singleton no container: um recorder
 * compartilhado misturaria o resultado de dois tenants previewando ao mesmo
 * tempo. Inocuidade não pode custar isolamento. Por isso a classe também NÃO é
 * registrada no token `AUTOMATION_ACTION_SINK` — quem responde por aquele token
 * continua sendo o sink real, e uma troca acidental (que silenciaria as
 * automações de verdade) não tem como acontecer.
 */
export class PreviewActionSink implements AutomationActionSink {
  private readonly requests: AutomationActionRequest[] = [];

  /** Pedidos que o executor teria despachado, na ordem. Só leitura. */
  get recorded(): readonly AutomationActionRequest[] {
    return this.requests;
  }

  /**
   * Registra e devolve o desfecho. `delivered: false` sempre — o campo existe
   * justamente para dizer "a intenção foi registrada e nada saiu para fora", e
   * aqui ele nunca é outra coisa.
   *
   * Custo zero: o dry-run não gasta orçamento de provedor. O `RunBudget` do
   * contrato continua sendo cobrado pelo chamador, então o teto por execução
   * vale igual — se um dia uma ação custar, o preview mostra o custo dela.
   */
  dispatch(request: AutomationActionRequest): Promise<AutomationActionOutcome> {
    this.requests.push(request);
    // Síncrono de propósito: não há E/S nenhuma a esperar aqui — é a forma do
    // contrato, não um trabalho adiado.
    return Promise.resolve({
      delivered: false,
      detail: 'dry-run: acao registrada no sandbox, nada foi executado',
      costUsd: 0,
    });
  }
}
