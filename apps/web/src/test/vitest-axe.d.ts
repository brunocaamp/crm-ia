/* eslint-disable @typescript-eslint/no-empty-object-type, @typescript-eslint/no-unused-vars */
import type { AxeMatchers } from 'vitest-axe';

// vitest-axe 0.1 augmenta o namespace legado `Vi.Assertion`, que o vitest 3
// nao usa mais. Augmentamos o modulo `vitest` diretamente para o TS enxergar
// `toHaveNoViolations` (registrado em runtime via expect.extend no setup).
// As interfaces sao "vazias" de proposito: e declaration merging, nao herança.
declare module 'vitest' {
  interface Assertion<T = unknown> extends AxeMatchers {}
  interface AsymmetricMatchersContaining extends AxeMatchers {}
}
