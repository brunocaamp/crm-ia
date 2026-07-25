import { computeBackoffDelay, parseRetryAfterSeconds } from './backoff';

// `random` fixo em 0 isola o componente exponencial; em 1, o jitter maximo.
const noJitter = () => 0;
const fullJitter = () => 1;

describe('computeBackoffDelay', () => {
  const opts = { baseMs: 500, maxMs: 8000, random: noJitter };

  it('cresce exponencialmente a cada tentativa', () => {
    expect(computeBackoffDelay(0, opts)).toBe(500);
    expect(computeBackoffDelay(1, opts)).toBe(1000);
    expect(computeBackoffDelay(2, opts)).toBe(2000);
    expect(computeBackoffDelay(3, opts)).toBe(4000);
  });

  it('nunca passa do teto, nem com jitter maximo', () => {
    expect(computeBackoffDelay(10, opts)).toBe(8000);
    expect(computeBackoffDelay(10, { ...opts, random: fullJitter })).toBe(8000);
  });

  it('soma jitter ao exponencial (dessincroniza replicas)', () => {
    // 500 (exponencial) + 1.0 * 500 (jitter) = 1000.
    expect(computeBackoffDelay(0, { ...opts, random: fullJitter })).toBe(1000);
  });

  it('Retry-After do provedor ganha do exponencial', () => {
    // Sem o header seria 500ms; o provedor pediu 3s.
    expect(computeBackoffDelay(0, { ...opts, retryAfterSeconds: 3 })).toBe(
      3000,
    );
  });

  it('Retry-After absurdo ainda respeita o teto', () => {
    expect(computeBackoffDelay(0, { ...opts, retryAfterSeconds: 3600 })).toBe(
      8000,
    );
  });
});

describe('parseRetryAfterSeconds', () => {
  it('le a forma numerica (segundos)', () => {
    expect(parseRetryAfterSeconds('30')).toBe(30);
    expect(parseRetryAfterSeconds(['12'])).toBe(12);
  });

  it('devolve null para ausente ou HTTP-date (cai no exponencial)', () => {
    expect(parseRetryAfterSeconds(undefined)).toBeNull();
    expect(parseRetryAfterSeconds('Wed, 21 Oct 2026 07:28:00 GMT')).toBeNull();
    expect(parseRetryAfterSeconds('-5')).toBeNull();
  });
});
