import * as fontkit from 'fontkit';

export const FONT_TECHNICAL_SCHEMA_VERSION = 1 as const;
export const FONT_TECHNICAL_PARSER = 'fontkit@3.0.0';

export interface FontTechnicalAxis {
  tag: string;
  min: number;
  default: number;
  max: number;
}

export interface FontTechnicalNamedInstance {
  name: string;
  coordinates: Record<string, number>;
}

export interface FontTechnicalProfile {
  schemaVersion: typeof FONT_TECHNICAL_SCHEMA_VERSION;
  parser: string;
  status: 'parsed' | 'failed';
  unitsPerEm: number | null;
  glyphCount: number | null;
  xHeight: number | null;
  capHeight: number | null;
  ascender: number | null;
  descender: number | null;
  lineGap: number | null;
  fsType: number | null;
  tables: string[] | null;
  features: string[] | null;
  axes: FontTechnicalAxis[] | null;
  namedInstances: FontTechnicalNamedInstance[] | null;
  error: string | null;
}

export function emptyTechnicalProfile(
  status: FontTechnicalProfile['status'],
  error: string | null,
  parser = FONT_TECHNICAL_PARSER,
): FontTechnicalProfile {
  return {
    schemaVersion: FONT_TECHNICAL_SCHEMA_VERSION,
    parser,
    status,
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
    error,
  };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function integerNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

function sanitizeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').trim();
  return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned || 'Unknown parse error';
}

interface FontLike {
  numGlyphs?: unknown;
  unitsPerEm?: unknown;
  directory?: { tables?: Record<string, unknown> };
  hhea?: { ascent?: unknown; descent?: unknown; lineGap?: unknown } | null;
  'OS/2'?: { xHeight?: unknown; capHeight?: unknown; fsType?: unknown } | null;
  GSUB?: unknown;
  GPOS?: unknown;
  variationAxes?: unknown;
  namedVariations?: unknown;
  _getTableStream?: (tag: string) => {
    pos?: number;
    readUInt16BE?: () => number;
  } | null;
}

function rawFsType(font: FontLike): number | null {
  const os2 = font['OS/2'];
  if (!os2) return null;
  if (typeof os2.fsType === 'number' && Number.isInteger(os2.fsType)) return os2.fsType;
  const getTableStream = font._getTableStream;
  if (typeof getTableStream !== 'function') return null;
  try {
    const stream = getTableStream.call(font, 'OS/2');
    if (!stream || typeof stream.readUInt16BE !== 'function') return null;
    const previous = typeof stream.pos === 'number' ? stream.pos : 0;
    try {
      stream.pos = previous + 8;
      const value = stream.readUInt16BE();
      return Number.isInteger(value) && value >= 0 && value <= 0xffff ? value : null;
    } finally {
      stream.pos = previous;
    }
  } catch {
    return null;
  }
}

function featureTags(table: unknown): string[] | null {
  if (!table || typeof table !== 'object') return [];
  const featureList = (table as { featureList?: unknown }).featureList;
  if (!Array.isArray(featureList)) return [];
  const tags: string[] = [];
  for (const item of featureList) {
    const tag =
      typeof item === 'string'
        ? item
        : item && typeof item === 'object' && typeof (item as { tag?: unknown }).tag === 'string'
          ? (item as { tag: string }).tag
          : null;
    if (tag) tags.push(tag.trim());
  }
  return tags;
}

function extractFeatures(font: FontLike, tableNames: string[]): string[] | null {
  const tags = new Set<string>();
  for (const tableName of ['GSUB', 'GPOS'] as const) {
    if (!tableNames.includes(tableName)) continue;
    try {
      const list = featureTags(font[tableName]);
      if (list === null) return null;
      for (const tag of list) if (tag) tags.add(tag);
    } catch {
      return null;
    }
  }
  return [...tags].sort();
}

function extractAxes(font: FontLike, tableNames: string[]): FontTechnicalAxis[] | null {
  if (!tableNames.includes('fvar')) return [];
  try {
    const axes = font.variationAxes;
    if (axes === null || axes === undefined) return [];
    if (typeof axes !== 'object') return null;
    const output: FontTechnicalAxis[] = [];
    for (const [tag, raw] of Object.entries(axes as Record<string, unknown>)) {
      if (!raw || typeof raw !== 'object') return null;
      const axis = raw as { min?: unknown; default?: unknown; max?: unknown };
      const min = finiteNumber(axis.min);
      const defaultValue = finiteNumber(axis.default);
      const max = finiteNumber(axis.max);
      if (min === null || defaultValue === null || max === null) return null;
      output.push({ tag, min, default: defaultValue, max });
    }
    return output.sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
  } catch {
    return null;
  }
}

function extractNamedInstances(
  font: FontLike,
  tableNames: string[],
): FontTechnicalNamedInstance[] | null {
  if (!tableNames.includes('fvar')) return [];
  try {
    const named = font.namedVariations;
    if (named === null || named === undefined) return [];
    if (typeof named !== 'object') return null;
    const output: FontTechnicalNamedInstance[] = [];
    for (const [name, raw] of Object.entries(named as Record<string, unknown>)) {
      if (!raw || typeof raw !== 'object') return null;
      const coordinates: Record<string, number> = {};
      for (const [axis, value] of Object.entries(raw as Record<string, unknown>)) {
        const numeric = finiteNumber(value);
        if (numeric === null) return null;
        coordinates[axis] = numeric;
      }
      output.push({ name, coordinates });
    }
    const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    return output.sort((a, b) => {
      const byName = compareText(a.name, b.name);
      if (byName !== 0) return byName;
      const aCoords = Object.keys(a.coordinates)
        .sort()
        .map((key) => [key, a.coordinates[key]] as const);
      const bCoords = Object.keys(b.coordinates)
        .sort()
        .map((key) => [key, b.coordinates[key]] as const);
      return compareText(JSON.stringify(aCoords), JSON.stringify(bCoords));
    });
  } catch {
    return null;
  }
}

export function extractTechnicalProfile(
  bytes: Uint8Array | Buffer,
  parser = FONT_TECHNICAL_PARSER,
): FontTechnicalProfile {
  try {
    const font = fontkit.create(bytes) as unknown as FontLike;
    const tables = font.directory?.tables;
    if (!tables || typeof tables !== 'object') {
      return emptyTechnicalProfile('failed', 'Missing sfnt table directory', parser);
    }
    const tableNames = Object.keys(tables).sort();
    const os2 = font['OS/2'] ?? null;
    const hhea = font.hhea ?? null;

    return {
      schemaVersion: FONT_TECHNICAL_SCHEMA_VERSION,
      parser,
      status: 'parsed',
      unitsPerEm: integerNumber(font.unitsPerEm),
      glyphCount: integerNumber(font.numGlyphs),
      xHeight: finiteNumber(os2?.xHeight),
      capHeight: finiteNumber(os2?.capHeight),
      ascender: finiteNumber(hhea?.ascent),
      descender: finiteNumber(hhea?.descent),
      lineGap: finiteNumber(hhea?.lineGap),
      fsType: rawFsType(font),
      tables: tableNames,
      features: extractFeatures(font, tableNames),
      axes: extractAxes(font, tableNames),
      namedInstances: extractNamedInstances(font, tableNames),
      error: null,
    };
  } catch (error) {
    return emptyTechnicalProfile('failed', sanitizeError(error), parser);
  }
}
