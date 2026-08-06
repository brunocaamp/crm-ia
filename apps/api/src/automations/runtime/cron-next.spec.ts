import { localMinuteKey, nextCronRun, wallClockIn } from './cron-next';

// Puro: nenhum banco, nenhum Redis. E o calculo que vira o score do ZSET de
// agendamento — errar aqui desloca TODA automacao com aquele cron.

describe('nextCronRun', () => {
  it('diario: proximo horario do mesmo dia', () => {
    const next = nextCronRun('0 9 * * *', new Date('2026-08-05T08:00:00Z'));
    expect(next?.toISOString()).toBe('2026-08-05T09:00:00.000Z');
  });

  it('e ESTRITAMENTE depois de `after` (nao redispara no mesmo minuto)', () => {
    // Sem isso, o sweeper reagendaria para agora e o mesmo tick rodaria em loop.
    const next = nextCronRun('0 9 * * *', new Date('2026-08-05T09:00:00Z'));
    expect(next?.toISOString()).toBe('2026-08-06T09:00:00.000Z');
  });

  it('semanal: pula para o proximo dia da semana', () => {
    // 2026-08-05 e quarta; o proximo domingo (dow=0) e 2026-08-09.
    const next = nextCronRun('30 8 * * 0', new Date('2026-08-05T10:00:00Z'));
    expect(next?.toISOString()).toBe('2026-08-09T08:30:00.000Z');
  });

  it('dow 7 tambem e domingo', () => {
    const next = nextCronRun('30 8 * * 7', new Date('2026-08-05T10:00:00Z'));
    expect(next?.toISOString()).toBe('2026-08-09T08:30:00.000Z');
  });

  it('passo: */15 cai no proximo quarto de hora', () => {
    const next = nextCronRun('*/15 * * * *', new Date('2026-08-05T10:07:00Z'));
    expect(next?.toISOString()).toBe('2026-08-05T10:15:00.000Z');
  });

  it('lista de horas', () => {
    const next = nextCronRun('0 9,18 * * *', new Date('2026-08-05T10:00:00Z'));
    expect(next?.toISOString()).toBe('2026-08-05T18:00:00.000Z');
  });

  it('respeita o fuso do gatilho (9h em Sao Paulo = 12h UTC)', () => {
    const next = nextCronRun(
      '0 9 * * *',
      new Date('2026-08-05T00:00:00Z'),
      'America/Sao_Paulo',
    );
    expect(next?.toISOString()).toBe('2026-08-05T12:00:00.000Z');
  });

  it('cron valido mas impossivel (30 de fevereiro) devolve null', () => {
    // Nao pode travar o sweeper varrendo para sempre.
    expect(nextCronRun('0 0 30 2 *', new Date('2026-08-05T00:00:00Z'))).toBe(
      null,
    );
  });

  it('expressao invalida devolve null em vez de lancar', () => {
    expect(nextCronRun('nao é cron', new Date())).toBe(null);
    expect(nextCronRun('0 9 * *', new Date())).toBe(null);
    expect(nextCronRun('99 9 * * *', new Date())).toBe(null);
  });

  describe('horario de verao (America/New_York)', () => {
    it('hora que NAO EXISTE (adiantamento) ainda dispara no mesmo dia local', () => {
      // 2026-03-08: as 02:00 o relogio pula para 03:00 — 02:30 nao existe.
      const next = nextCronRun(
        '30 2 * * *',
        new Date('2026-03-08T00:00:00Z'),
        'America/New_York',
      );
      expect(next).not.toBe(null);
      const wall = wallClockIn(next as Date, 'America/New_York');
      // O dia nao e pulado (a automacao roda um pouco mais tarde, nao deixa de
      // rodar) e o instante devolvido existe de verdade.
      expect(wall.day).toBe(8);
      expect(wall.hour).toBe(3);
    });

    it('hora REPETIDA (atraso) gera um unico disparo', () => {
      // 2026-11-01: 01:30 acontece duas vezes (EDT e EST).
      const first = nextCronRun(
        '30 1 * * *',
        new Date('2026-11-01T00:00:00Z'),
        'America/New_York',
      );
      const second = nextCronRun(
        '30 1 * * *',
        first as Date,
        'America/New_York',
      );
      expect(wallClockIn(first as Date, 'America/New_York').day).toBe(1);
      // O proximo disparo ja e o do dia seguinte: nao ha dois disparos de 01:30.
      expect(wallClockIn(second as Date, 'America/New_York').day).toBe(2);
    });
  });
});

describe('localMinuteKey', () => {
  it('identifica a minuta LOCAL (a identidade de um disparo)', () => {
    expect(
      localMinuteKey(new Date('2026-08-05T12:00:00Z'), 'America/Sao_Paulo'),
    ).toBe('2026-08-05T09:00');
    expect(localMinuteKey(new Date('2026-08-05T12:00:00Z'), 'UTC')).toBe(
      '2026-08-05T12:00',
    );
  });

  it('dois instantes da MESMA minuta local dao a mesma chave', () => {
    // E o que faz o run ser idempotente por horario nominal: dois ticks do
    // sweeper no mesmo minuto reusam a mesma linha em vez de notificar 2x.
    const a = localMinuteKey(new Date('2026-08-05T09:00:10Z'), 'UTC');
    const b = localMinuteKey(new Date('2026-08-05T09:00:59Z'), 'UTC');
    expect(a).toBe(b);
  });
});
