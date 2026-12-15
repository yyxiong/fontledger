import { beforeEach, describe, expect, it, vi } from 'vitest';

const createMock = vi.fn();

vi.mock('fontkit', () => ({
  create: (...args: unknown[]) => createMock(...args),
}));

import { extractTechnicalProfile } from './font-technical.js';

function fakeFont(overrides: Record<string, unknown> = {}) {
  return {
    numGlyphs: 42,
    unitsPerEm: 1000,
    directory: {
      tables: {
        'OS/2': {},
        GSUB: {},
        GPOS: {},
        fvar: {},
        head: {},
        hhea: {},
        maxp: {},
      },
    },
    hhea: { ascent: 800, descent: -200, lineGap: 50 },
    'OS/2': { xHeight: 500, capHeight: 700, fsType: { noEmbedding: false } },
    GSUB: { featureList: [{ tag: 'liga' }, { tag: 'kern' }] },
    GPOS: { featureList: [{ tag: 'kern' }, { tag: 'mark' }] },
    variationAxes: {
      wght: { min: 100, default: 400, max: 900 },
      wdth: { min: 75, default: 100, max: 125 },
    },
    namedVariations: {
      Bold: { wght: 700, wdth: 100 },
      Regular: { wght: 400, wdth: 100 },
    },
    _getTableStream: () => ({
      pos: 12,
      readUInt16BE: () => 8,
    }),
    ...overrides,
  };
}

describe('extractTechnicalProfile', () => {
  beforeEach(() => {
    createMock.mockReset();
  });

  it('normalizes metrics, tables, features, axes and named instances', () => {
    createMock.mockReturnValue(fakeFont());
    const profile = extractTechnicalProfile(Buffer.from('font'));
    expect(profile).toMatchObject({
      schemaVersion: 1,
      parser: 'fontkit@3.0.0',
      status: 'parsed',
      unitsPerEm: 1000,
      glyphCount: 42,
      xHeight: 500,
      capHeight: 700,
      ascender: 800,
      descender: -200,
      lineGap: 50,
      fsType: 8,
      tables: ['GPOS', 'GSUB', 'OS/2', 'fvar', 'head', 'hhea', 'maxp'],
      features: ['kern', 'liga', 'mark'],
      axes: [
        { tag: 'wdth', min: 75, default: 100, max: 125 },
        { tag: 'wght', min: 100, default: 400, max: 900 },
      ],
      namedInstances: [
        { name: 'Bold', coordinates: { wght: 700, wdth: 100 } },
        { name: 'Regular', coordinates: { wght: 400, wdth: 100 } },
      ],
      error: null,
    });
  });

  it('preserves explicit nulls and empty arrays for absent optional tables', () => {
    createMock.mockReturnValue(
      fakeFont({
        directory: { tables: { head: {}, hhea: {}, maxp: {} } },
        hhea: null,
        'OS/2': null,
        GSUB: undefined,
        GPOS: undefined,
        variationAxes: undefined,
        namedVariations: undefined,
      }),
    );
    const profile = extractTechnicalProfile(Buffer.from('font'));
    expect(profile).toMatchObject({
      status: 'parsed',
      unitsPerEm: 1000,
      glyphCount: 42,
      xHeight: null,
      capHeight: null,
      ascender: null,
      descender: null,
      lineGap: null,
      fsType: null,
      tables: ['head', 'hhea', 'maxp'],
      features: [],
      axes: [],
      namedInstances: [],
      error: null,
    });
  });

  it('marks a field null when optional table decoding throws', () => {
    const font = fakeFont({ GSUB: undefined });
    Object.defineProperty(font, 'GSUB', {
      get() {
        throw new Error('bad GSUB');
      },
    });
    createMock.mockReturnValue(font);
    const profile = extractTechnicalProfile(Buffer.from('font'));
    expect(profile.status).toBe('parsed');
    expect(profile.features).toBeNull();
    expect(profile.unitsPerEm).toBe(1000);
  });

  it('returns an explicit failed profile when font parsing throws', () => {
    createMock.mockImplementation(() => {
      throw new Error('Invalid sfnt\nheader');
    });
    const profile = extractTechnicalProfile(Buffer.from('broken'));
    expect(profile).toMatchObject({
      status: 'failed',
      unitsPerEm: null,
      glyphCount: null,
      xHeight: null,
      capHeight: null,
      ascender: null,
      descender: null,
      lineGap: null,
      fsType: null,
      tables: null,
      features: null,
      axes: null,
      namedInstances: null,
      error: 'Invalid sfnt header',
    });
  });

  it('truncates long error messages', () => {
    createMock.mockImplementation(() => {
      throw new Error('x'.repeat(400));
    });
    const profile = extractTechnicalProfile(Buffer.from('broken'));
    expect(profile.error).toHaveLength(200);
    expect(profile.error?.endsWith('...')).toBe(true);
  });
});
