import { describe, expect, it } from 'vitest';
import type { Placeholder } from './index.js';

describe('@crm-ia/shared', () => {
  it('exports and type-checks the placeholder contract', () => {
    const value: Placeholder = {};
    expect(value).toEqual({});
  });
});
