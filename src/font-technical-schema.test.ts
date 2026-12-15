import { describe, expect, it } from 'vitest';
import { FontFileRecord } from './schema.js';
import { emptyTechnicalProfile } from './font-technical.js';

const base = {
  id: 'file_test',
  fontVersionId: 'ver_test',
  filename: 'Test.ttf',
  format: 'ttf',
  sourceUrl: 'https://example.com/Test.ttf',
  sha256: 'a'.repeat(64),
  fileSize: 100,
};

describe('FontFileRecord technical schema', () => {
  it('accepts parsed and failed profiles with explicit nulls', () => {
    const parsed = FontFileRecord.safeParse({
      ...base,
      technical: {
        ...emptyTechnicalProfile('parsed', null),
        unitsPerEm: 1000,
        glyphCount: 10,
        xHeight: null,
        capHeight: 700,
        ascender: 800,
        descender: -200,
        lineGap: 0,
        fsType: 0,
        tables: ['head'],
        features: [],
        axes: [],
        namedInstances: [],
      },
    });
    expect(parsed.success).toBe(true);

    const failed = FontFileRecord.safeParse({
      ...base,
      technical: emptyTechnicalProfile('failed', 'corrupt font'),
    });
    expect(failed.success).toBe(true);
  });

  it('rejects failed profiles that leak guessed values or lack an error', () => {
    const leaked = FontFileRecord.safeParse({
      ...base,
      technical: {
        ...emptyTechnicalProfile('failed', 'corrupt font'),
        unitsPerEm: 1000,
      },
    });
    expect(leaked.success).toBe(false);

    const noError = FontFileRecord.safeParse({
      ...base,
      technical: emptyTechnicalProfile('failed', null),
    });
    expect(noError.success).toBe(false);
  });

  it('rejects parsed profiles with an error and out-of-range fsType', () => {
    const withError = FontFileRecord.safeParse({
      ...base,
      technical: { ...emptyTechnicalProfile('parsed', null), error: 'unexpected' },
    });
    expect(withError.success).toBe(false);

    const fsType = FontFileRecord.safeParse({
      ...base,
      technical: { ...emptyTechnicalProfile('parsed', null), fsType: 70000 },
    });
    expect(fsType.success).toBe(false);
  });
});
