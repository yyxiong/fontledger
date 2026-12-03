import { describe, expect, it } from 'vitest';
import { evaluateCases } from './evaluation.js';

describe('Golden Dataset runner', () => {
  it('passes all shipped cases', async () => {
    const result = await evaluateCases();
    expect(result.failures).toEqual([]);
    expect(result.passed.length).toBeGreaterThanOrEqual(4);
    expect(result.total).toBeGreaterThanOrEqual(4);
  });
});
