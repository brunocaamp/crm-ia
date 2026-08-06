// Guardrails de execucao de automacao (F3-T5). PUROS (env + aritmetica), sem
// NestJS — a mesma razao do `AgentLimits` do services/ai: limite tem de ser
// testavel sem subir nada.
//
// Todos sao lidos em RUNTIME (nunca constante de build/decorator), padrao do
// DASHBOARD_MAX_PANELS: assim os testes sobrescrevem por env e producao ajusta
// sem redeploy do codigo.

export type Guardrail =
  'kill_switch' | 'rate_limit' | 'cost_cap' | 'timeout' | 'max_attempts';

// Guardrail que disparou. NAO e erro de sistema: vira `skipped`/`failed` com
// motivo no ledger (mesmo contrato do AgentRunResponse da F1-T4, que devolve
// HTTP 200 com status="failed" em vez de 500).
export class AutomationGuardrailError extends Error {
  constructor(
    readonly guardrail: Guardrail,
    message: string,
  ) {
    super(message);
    this.name = 'AutomationGuardrailError';
  }
}

export interface AutomationLimits {
  // Teto de duracao de UMA execucao.
  timeoutSeconds: number;
  // Teto de custo de UMA execucao (hoje so a acao gasta; ver RunBudget).
  costCapUsd: number;
  // Teto de execucoes por tenant por hora — o que impede um cron de 1 minuto
  // (ou uma tempestade de eventos) de virar carga ilimitada.
  maxRunsPerTenantHour: number;
  // Corte de poison message: mesma ideia do ETL_MAX_JOB_ATTEMPTS.
  maxAttempts: number;
}

function positiveNumber(raw: string | undefined, fallback: number): number {
  const value = Number(raw ?? '');
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function automationLimits(): AutomationLimits {
  return {
    timeoutSeconds: positiveNumber(
      process.env.AUTOMATION_RUN_TIMEOUT_SECONDS,
      60,
    ),
    costCapUsd: positiveNumber(process.env.AUTOMATION_RUN_COST_CAP_USD, 0.1),
    maxRunsPerTenantHour: positiveNumber(
      process.env.AUTOMATION_MAX_RUNS_PER_TENANT_HOUR,
      120,
    ),
    maxAttempts: positiveNumber(process.env.AUTOMATION_MAX_RUN_ATTEMPTS, 5),
  };
}

/**
 * Ledger de custo de UMA execucao. Fail-closed: `charge` lanca ANTES de deixar
 * o gasto passar do teto, e quem cobra e quem gasta (o sink da acao; leitura de
 * metrica e SQL nosso e nao custa token).
 *
 * ⚠️ Nota honesta: as acoes embutidas de hoje sao baratas, entao na pratica o
 * cap so aperta quando a F3-T6 ligar uma acao que chama o servico de IA. O
 * mecanismo existe e e cobrado — nao e um numero decorativo.
 */
export class RunBudget {
  private spent = 0;

  constructor(private readonly capUsd: number) {}

  get spentUsd(): number {
    return this.spent;
  }

  get remainingUsd(): number {
    return Math.max(0, this.capUsd - this.spent);
  }

  /** Pre-check: cabe gastar `usd`? Lanca sem gastar se nao couber. */
  assertAffordable(usd: number): void {
    if (this.spent + usd > this.capUsd) {
      throw new AutomationGuardrailError(
        'cost_cap',
        `custo da execucao passaria de $${this.capUsd.toFixed(4)}`,
      );
    }
  }

  charge(usd: number): void {
    this.assertAffordable(usd);
    this.spent += usd;
  }
}

/**
 * Aplica o teto de duracao.
 *
 * ⚠️ O trabalho em voo NAO e cancelado (Node nao mata uma promise pendente): a
 * garantia e nunca esperar para sempre e nunca segurar o worker. O resultado
 * tardio e ignorado e o run fica `failed` com motivo `timeout`.
 */
export async function withTimeout<T>(
  work: Promise<T>,
  seconds: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new AutomationGuardrailError(
                'timeout',
                `execucao passou de ${seconds}s`,
              ),
            ),
          seconds * 1000,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
