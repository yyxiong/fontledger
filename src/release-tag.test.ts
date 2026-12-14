import { describe, expect, it } from 'vitest';
import { assertDataTag, nextDataTag, resolveDataTag } from './release-tag.js';

describe('assertDataTag', () => {
  it('accepts an explicit release tag', () => {
    expect(assertDataTag('data-v0.5.0')).toBe('data-v0.5.0');
    expect(assertDataTag('  data-v1.20.3  ')).toBe('data-v1.20.3');
  });

  it('rejects malformed or non-data tags', () => {
    expect(() => assertDataTag('v0.5.0')).toThrow(/invalid data tag/);
    expect(() => assertDataTag('data-v0.5')).toThrow(/invalid data tag/);
    expect(() => assertDataTag('data-v0.5.0-rc1')).toThrow(/invalid data tag/);
    expect(() => assertDataTag('')).toThrow(/invalid data tag/);
  });

  it('rejects numeric parts with leading zeros', () => {
    expect(() => assertDataTag('data-v00.5.0')).toThrow(/leading zeros/);
    expect(() => assertDataTag('data-v0.05.0')).toThrow(/leading zeros/);
  });
});

describe('resolveDataTag', () => {
  it('uses the explicit tag even when it already exists', () => {
    expect(resolveDataTag(['data-v0.4.0', 'data-v0.5.0'], 'data-v0.5.0')).toBe('data-v0.5.0');
  });

  it('falls back to the next patch tag when no explicit tag is given', () => {
    expect(resolveDataTag(['data-v0.4.0'])).toBe('data-v0.4.1');
    expect(resolveDataTag(['data-v0.4.0'], '  ')).toBe('data-v0.4.1');
  });
});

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
