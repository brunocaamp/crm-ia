// Leitura de env dos adapters (F2-T6). Duas funcoes que ja estavam copiadas em
// tres adapters — o GSC seria a quarta copia, e a quarta copia e onde o padrao
// vira modulo.
//
// Ambas sao TOLERANTES de proposito: valor podre em env de comportamento cai no
// default em vez de derrubar o boot. Env que guarda SEGREDO segue a regra oposta
// (falha fechada) e nao passa por aqui.

// Numero positivo com teto. Ausente, zero, negativo ou nao-numerico => default.
export function positiveEnv(
  name: string,
  fallback: number,
  max: number,
): number {
  const value = Number(process.env[name] ?? '');
  if (!Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(Math.floor(value), max);
}

// Lista separada por virgula.
//
// A distincao que importa: env AUSENTE = lista default; env VAZIA = lista VAZIA
// (o chamador decide o que isso significa). Nasceu no Instagram, onde desligar
// um grupo de metricas e uma alavanca legitima de cota: `INSTAGRAM_PERIOD_METRICS=`
// precisa significar "nao puxe", nao "puxe o default".
export function listEnv(name: string, fallback: readonly string[]): string[] {
  const raw = process.env[name];
  if (raw === undefined) {
    return [...fallback];
  }
  return raw
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '');
}
