// Proximo disparo de um cron de 5 campos, com fuso IANA (F3-T5).
//
// PURO e sem dependencia nova — mesmo precedente do `validateCron` (F3-T3, que
// valida a mesma gramatica). O agendamento em si mora num ZSET do Redis (score =
// instante do proximo disparo); esta funcao e quem calcula esse score.
//
// A expressao ja chegou VALIDADA pelo `validateAutomationSpec`; ainda assim as
// funcoes aqui devolvem `null` em vez de lancar quando nao conseguem expandir um
// campo — um cron impossivel nao pode derrubar o sweeper de todos os tenants.

const MINUTE_MS = 60_000;

// Teto da busca. Um cron valido mas impossivel (`0 0 30 2 *` — 30 de fevereiro)
// simplesmente nao tem proximo disparo; sem teto a varredura nao terminaria.
const MAX_LOOKAHEAD_DAYS = 370;

interface CronSets {
  minutes: number[];
  hours: number[];
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  // Semantica classica do cron: quando dia-do-mes E dia-da-semana estao os dois
  // restritos, o dia casa se QUALQUER um casar (OR). Se so um esta restrito, ele
  // manda sozinho.
  domRestricted: boolean;
  dowRestricted: boolean;
}

// Expande `*`, `a`, `a-b`, `a-b/n`, `*/n` e listas `x,y,z` para os numeros do
// intervalo. Devolve null se a forma nao for reconhecida.
function expandField(raw: string, min: number, max: number): number[] | null {
  const values = new Set<number>();
  for (const part of raw.split(',')) {
    if (part === '') return null;
    const slash = part.split('/');
    if (slash.length > 2) return null;
    let step = 1;
    if (slash.length === 2) {
      const parsed = Number(slash[1]);
      if (!Number.isInteger(parsed) || parsed <= 0) return null;
      step = parsed;
    }
    const range = slash[0];

    let start: number;
    let end: number;
    if (range === '*') {
      start = min;
      end = max;
    } else {
      const bounds = range.split('-');
      if (bounds.length > 2) return null;
      const numbers = bounds.map(Number);
      if (
        numbers.some((n) => !Number.isInteger(n) || n < min || n > max) ||
        (bounds.length === 2 && numbers[0] > numbers[1])
      ) {
        return null;
      }
      // `5/2` (passo sem intervalo) e invalido, igual ao validateCron.
      if (bounds.length === 1 && slash.length === 2) return null;
      start = numbers[0];
      end = bounds.length === 2 ? numbers[1] : numbers[0];
    }
    for (let value = start; value <= end; value += step) {
      values.add(value);
    }
  }
  return [...values].sort((a, b) => a - b);
}

function parseCron(expression: string): CronSets | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;

  const minutes = expandField(fields[0], 0, 59);
  const hours = expandField(fields[1], 0, 23);
  const daysOfMonth = expandField(fields[2], 1, 31);
  const months = expandField(fields[3], 1, 12);
  const daysOfWeek = expandField(fields[4], 0, 7);
  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) return null;

  return {
    minutes,
    hours,
    daysOfMonth: new Set(daysOfMonth),
    months: new Set(months),
    // 0 e 7 sao domingo.
    daysOfWeek: new Set(daysOfWeek.map((day) => (day === 7 ? 0 : day))),
    domRestricted: fields[2] !== '*',
    dowRestricted: fields[4] !== '*',
  };
}

// --- Conversao de fuso (sem dependencia; Intl faz o trabalho) --------------

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
    formatterCache.set(timezone, formatter);
  }
  return formatter;
}

const WEEKDAY_INDEX: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export interface WallClock {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 = domingo
}

/** Relogio de parede do instante `date` no fuso `timezone`. */
export function wallClockIn(date: Date, timezone: string): WallClock {
  const parts = formatterFor(timezone).formatToParts(date);
  const get = (type: string): string =>
    parts.find((part) => part.type === type)?.value ?? '0';
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')),
    minute: Number(get('minute')),
    second: Number(get('second')),
    weekday: WEEKDAY_INDEX[get('weekday')] ?? 0,
  };
}

// Offset do fuso NAQUELE instante (ms). Positivo a leste de Greenwich.
function offsetMs(date: Date, timezone: string): number {
  const wall = wallClockIn(date, timezone);
  const asUtc = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second,
  );
  return asUtc - date.getTime();
}

/**
 * Instante UTC correspondente a uma hora de PAREDE naquele fuso.
 *
 * ⚠️ Horario de verao: numa hora que NAO EXISTE (adiantamento do relogio), o
 * resultado cai logo depois da lacuna — a automacao roda um pouco mais tarde
 * naquele dia em vez de nao rodar. Numa hora REPETIDA
 * (atraso do relogio) so um dos dois instantes e devolvido: um disparo, nunca
 * dois. Como a chave de idempotencia do run e a minuta LOCAL, os dois casos
 * geram no maximo um run.
 */
export function zonedWallClockToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
): Date {
  const asUtc = Date.UTC(year, month - 1, day, hour, minute);
  // 1a aproximacao com o offset do "mesmo" instante lido como UTC; a 2a corrige
  // quando a aproximacao caiu do outro lado de uma transicao.
  const first = offsetMs(new Date(asUtc), timezone);
  const candidates = [asUtc - first];
  const second = offsetMs(new Date(candidates[0]), timezone);
  if (second !== first) {
    candidates.push(asUtc - second);
  }

  // Vale a candidata que RECONSTROI a hora pedida — e o unico jeito de saber
  // qual dos dois offsets era o certo sem tabela de transicoes.
  for (const candidate of candidates) {
    const wall = wallClockIn(new Date(candidate), timezone);
    if (wall.day === day && wall.hour === hour && wall.minute === minute) {
      return new Date(candidate);
    }
  }
  // Nenhuma reconstroi => a hora nao existe naquele dia (adiantamento do
  // relogio). A mais tardia e a que cai DEPOIS da lacuna.
  return new Date(Math.max(...candidates));
}

/**
 * Chave da minuta local — a identidade de um disparo de cron ("2026-08-05T09:00"
 * em America/Sao_Paulo). E o que entra no `dedupe_key` do run: dois ticks do
 * sweeper para o mesmo horario nominal reusam a MESMA linha em vez de notificar
 * duas vezes.
 */
export function localMinuteKey(date: Date, timezone: string): string {
  const w = wallClockIn(date, timezone);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${w.year}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}`;
}

/**
 * Proximo instante ESTRITAMENTE depois de `after` em que o relogio de parede do
 * fuso casa com a expressao. `null` = expressao invalida ou sem disparo nos
 * proximos ~370 dias (ex.: "30 de fevereiro").
 *
 * Varre DIA a dia (nao minuto a minuto): os minutos/horas validos ja estao
 * expandidos, entao cada dia custa uma conversao de fuso, nao 1440.
 */
export function nextCronRun(
  expression: string,
  after: Date,
  timezone = 'UTC',
): Date | null {
  const cron = parseCron(expression);
  if (!cron) return null;

  // O disparo tem resolucao de minuto: comeca a busca na minuta seguinte.
  const start = new Date(
    Math.floor(after.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS,
  );

  let cursor = start;
  for (let dayOffset = 0; dayOffset <= MAX_LOOKAHEAD_DAYS; dayOffset += 1) {
    const wall = wallClockIn(cursor, timezone);
    if (matchesDay(cron, wall)) {
      const fire = firstFireOfDay(cron, wall, timezone, start);
      if (fire) return fire;
    }
    // Pula para o comeco do proximo dia local. +26h e depois trunca: cobre
    // qualquer transicao de horario de verao sem pular um dia inteiro.
    const nextDayStart = zonedWallClockToUtc(
      wall.year,
      wall.month,
      wall.day,
      0,
      0,
      timezone,
    );
    cursor = new Date(nextDayStart.getTime() + 26 * 60 * MINUTE_MS);
    const nextWall = wallClockIn(cursor, timezone);
    cursor = zonedWallClockToUtc(
      nextWall.year,
      nextWall.month,
      nextWall.day,
      0,
      0,
      timezone,
    );
  }
  return null;
}

function matchesDay(cron: CronSets, wall: WallClock): boolean {
  if (!cron.months.has(wall.month)) return false;
  const domMatch = cron.daysOfMonth.has(wall.day);
  const dowMatch = cron.daysOfWeek.has(wall.weekday);
  if (cron.domRestricted && cron.dowRestricted) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

// Primeiro horario valido DESTE dia local que caia em/depois de `notBefore`.
function firstFireOfDay(
  cron: CronSets,
  wall: WallClock,
  timezone: string,
  notBefore: Date,
): Date | null {
  for (const hour of cron.hours) {
    for (const minute of cron.minutes) {
      const candidate = zonedWallClockToUtc(
        wall.year,
        wall.month,
        wall.day,
        hour,
        minute,
        timezone,
      );
      if (candidate.getTime() >= notBefore.getTime()) {
        return candidate;
      }
    }
  }
  return null;
}
