import type { AutomationSpec } from '../spec/automation-spec';
import { nextCronRun } from './cron-next';

// Expansão dos disparos de uma automação dentro de uma janela HISTÓRICA
// (F3-T7). PURO — sem NestJS, sem banco, sem relógio implícito.
//
// 🔴 A fidelidade do "quando" vem do REÚSO: é o mesmo `nextCronRun` que o
// scheduler usa para calcular o score do ZSET (F3-T5), então fuso e o
// comportamento já documentado de horário de verão são os mesmos aqui e lá.
// Reimplementar a expansão seria inventar um segundo cron.

const DAY_MS = 24 * 60 * 60 * 1000;

// Tetos do PRÓPRIO preview — ele roda dentro do request, ao contrário do
// executor, que roda no worker. Lidos em runtime (padrão do projeto).
export function previewLimits(): { maxDays: number; maxTriggers: number } {
  return {
    maxDays: positiveInt(process.env.AUTOMATION_PREVIEW_MAX_DAYS, 90),
    maxTriggers: positiveInt(process.env.AUTOMATION_PREVIEW_MAX_TRIGGERS, 200),
  };
}

export function defaultPreviewDays(): number {
  return positiveInt(process.env.AUTOMATION_PREVIEW_DEFAULT_DAYS, 30);
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw ?? '');
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

export interface PreviewWindow {
  from: Date;
  to: Date;
  days: number;
}

/**
 * Janela histórica a simular: `days` dias COMPLETOS terminando na meia-noite
 * UTC de hoje. O dia em curso fica de fora pela mesma razão do executor — ele
 * ainda está mudando, e comparar meio dia com um limiar diário mentiria.
 */
export function previewWindow(days: number, now: Date): PreviewWindow {
  const capped = Math.min(
    Math.max(Math.trunc(days), 1),
    previewLimits().maxDays,
  );
  const to = new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS);
  return { from: new Date(to.getTime() - capped * DAY_MS), to, days: capped };
}

export interface SimulatedTriggers {
  /** Instantes em que a automação teria disparado, do mais antigo ao mais novo. */
  at: Date[];
  /**
   * Quantos disparos a janela inteira teria. `null` quando o teto obrigou a
   * cortar: contar exatamente exigiria varrer a janela inteira, que é o custo
   * que o teto existe para evitar — dizer "não contei" é mais honesto do que
   * estimar um número.
   */
  total: number | null;
  truncated: boolean;
}

// Teto de varredura no caso denso. `nextCronRun` custa conversões de fuso, e um
// cron de 1 minuto em 90 dias são 129.600 disparos — varrer tudo dentro de um
// request não é opção. O fator sobre `maxTriggers` dá folga para a estimativa
// de cadência errar sem cortar antes do fim da janela.
const DENSE_SCAN_FACTOR = 8;

function scanForward(
  expression: string,
  timezone: string,
  from: Date,
  to: Date,
  maxTriggers: number,
  maxIterations: number,
): { at: Date[]; overflowed: boolean } {
  const at: Date[] = [];
  // `nextCronRun` é estritamente posterior a `after`: começar um minuto antes
  // do início inclui um disparo exatamente em `from`.
  let cursor = new Date(from.getTime() - 60_000);

  for (let i = 0; i < maxIterations; i += 1) {
    const next = nextCronRun(expression, cursor, timezone);
    // `null` = cron sem próximo disparo (ex.: "30 de fevereiro"). Não trava o
    // preview e não finge que rodaria.
    if (!next || next.getTime() > to.getTime()) {
      return { at, overflowed: false };
    }
    at.push(next);
    if (at.length > maxTriggers) {
      at.shift(); // mantém a cauda: os disparos mais recentes
    }
    cursor = next;
  }
  return { at, overflowed: true };
}

/**
 * Disparos de um cron dentro da janela.
 *
 * Truncando, ficam os disparos MAIS RECENTES — "o que aconteceu ultimamente" é
 * o que responde a pergunta de quem vai ativar. Quem chama recebe `total` e
 * `truncated` para dizer isso na resposta; o corte nunca é silencioso.
 *
 * Duas passadas para manter a varredura limitada: a primeira tenta a janela
 * inteira e, se couber no teto, o resultado é exato. Se estourar, a cadência
 * média da primeira passada reancora o início perto do fim da janela, e a
 * segunda coleta os mais recentes. Sem isso, a passada única teria de escolher
 * entre "os mais antigos" (barato e menos útil) e varrer sem teto.
 */
export function simulateCronTriggers(
  expression: string,
  timezone: string,
  window: PreviewWindow,
  maxTriggers: number = previewLimits().maxTriggers,
): SimulatedTriggers {
  const first = scanForward(
    expression,
    timezone,
    window.from,
    window.to,
    maxTriggers + 1,
    maxTriggers + 1,
  );
  if (!first.overflowed && first.at.length <= maxTriggers) {
    return { at: first.at, total: first.at.length, truncated: false };
  }

  // Cadência média observada; com um disparo só não há intervalo a estimar.
  const sample = first.at;
  const span = sample[sample.length - 1].getTime() - sample[0].getTime();
  const averageGapMs = sample.length > 1 ? span / (sample.length - 1) : DAY_MS;
  const anchored = new Date(
    Math.max(
      window.from.getTime(),
      window.to.getTime() - maxTriggers * averageGapMs,
    ),
  );

  const second = scanForward(
    expression,
    timezone,
    anchored,
    window.to,
    maxTriggers,
    maxTriggers * DENSE_SCAN_FACTOR,
  );
  return { at: second.at, total: null, truncated: true };
}

/**
 * Disparos a simular para uma spec qualquer.
 *
 * 🔴 Gatilho por EVENTO não é replayável: não guardamos log histórico de
 * eventos, e a cadência real depende de quantas vezes a ingestão rodou. Em vez
 * de inventar um ritmo, o sandbox faz UMA avaliação sobre a janela pedida e
 * quem chama diz isso em texto. Reconstruir de `etl_jobs` é follow-up.
 */
export function simulateTriggers(
  spec: AutomationSpec,
  window: PreviewWindow,
  maxTriggers: number = previewLimits().maxTriggers,
): SimulatedTriggers {
  if (spec.trigger.type !== 'cron') {
    return { at: [window.to], total: 1, truncated: false };
  }

  return simulateCronTriggers(
    spec.trigger.expression,
    spec.trigger.timezone ?? 'UTC',
    window,
    maxTriggers,
  );
}
