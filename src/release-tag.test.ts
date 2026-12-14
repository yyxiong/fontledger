import { describe, expect, it } from 'vitest';
import { nextDataTag } from './release-tag.js';

describe('nextDataTag', () => {
  it('starts at data-v0.1.0 when no tags exist', () => {
    expect(nextDataTag([])).toBe('data-v0.1.0');
  });

  it('bumps the highest patch version', () => {
    expect(nextDataTag(['data-v0.4.0', 'data-v0.4.2', 'data-v0.3.9'])).toBe('data-v0.4.3');
  });

  it('handles duplicate tags without skipping a patch', () => {
    expect(nextDataTag(['data-v0.2.0', 'data-v0.2.0'])).toBe('data-v0.2.1');
  });

  it('ignores unrelated or malformed tags', () => {
    expect(nextDataTag(['v1.2.3', 'data-v1.2', 'data-v1.2.3-rc1', 'data-v0.9.9'])).toBe(
      'data-v0.9.10',
    );
  });
});
