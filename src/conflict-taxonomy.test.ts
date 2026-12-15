import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SourceRecord } from './schema.js';

const DATASETS = new URL('../datasets/', import.meta.url);
const readJson = <T>(relative: string): T =>
  JSON.parse(readFileSync(new URL(relative, DATASETS), 'utf8')) as T;

describe('curated conflict materiality in datasets/sources.json', () => {
  const sources = SourceRecord.array().parse(readJson('sources.json'));
  const byId = new Map(sources.map((source) => [source.id, source]));

  it('classifies attribution-only revisions as non_substantive license_revision', () => {
    const nonSubstantive = sources
      .filter((source) => source.conflict?.materiality === 'non_substantive')
      .map((source) => source.id)
      .sort();
    expect(nonSubstantive).toEqual([
      'gf-firacode',
      'gf-notosansthai',
      'gf-roboto',
      'rsms-inter@4.1',
    ]);
    for (const id of nonSubstantive) {
      const source = byId.get(id)!;
      expect(source.conflict?.type, id).toBe('license_revision');
      expect(source.licenseHistory?.length, id).toBeGreaterThan(0);
    }
  });

  it('keeps RFN and license-changing revisions substantive', () => {
    for (const id of [
      'gf-montserrat',
      'gf-playfairdisplay',
      'gf-noto-sans-sc@revision-review',
    ]) {
      const source = byId.get(id)!;
      expect(source.conflict, id).toMatchObject({
        type: 'license_revision',
        materiality: 'substantive',
      });
    }
    for (const source of sources) {
      if (!source.conflict || source.conflict.type === 'license_revision') continue;
      expect(source.conflict.materiality, source.id).toBe('substantive');
    }
  });
});

describe('normalized conflict outcomes', () => {
  const families = [
    ...readdirSync(new URL('families/', DATASETS))
      .filter((name) => name.endsWith('.json'))
      .map((name) => readJson<{ id: string; name: string }>(`families/${name}`)),
    ...readJson<Array<{ id: string; name: string }>>('catalog/families.json'),
  ];
  const familyNames = new Map(families.map((family) => [family.id, family.name]));
  const versions = readdirSync(new URL('versions/', DATASETS))
    .filter((name) => name.endsWith('.json'))
    .map((name) =>
      readJson<{
        id: string;
        fontFamilyId: string;
        version?: string | null;
        verificationStatus: string;
        conflict?: { type: string; materiality: string };
        evidenceIds: string[];
      }>(`versions/${name}`),
    );
  const conflicts = readJson<Array<{ sourceId: string; familyName: string }>>(
    'changes/conflicts.json',
  );

  it('keeps non-substantive revisions traceable but not conflicting', () => {
    const expected = [
      { familyName: 'Roboto', sourceId: 'gf-roboto', version: null },
      { familyName: 'Noto Sans Thai', sourceId: 'gf-notosansthai', version: null },
      { familyName: 'Fira Code', sourceId: 'gf-firacode', version: null },
      { familyName: 'Inter', sourceId: 'rsms-inter@4.1', version: '4.1' },
    ];
    for (const { familyName, sourceId, version } of expected) {
      const matching = versions.find(
        (item) =>
          familyNames.get(item.fontFamilyId) === familyName &&
          (version === null || item.version === version) &&
          item.evidenceIds.length >= 2,
      );
      expect(matching, familyName).toBeDefined();
      expect(matching!.verificationStatus, familyName).toBe('needs_review');
      expect(matching!.conflict, familyName).toBeUndefined();
      expect(matching!.evidenceIds.length, familyName).toBeGreaterThanOrEqual(2);
      expect(
        conflicts.some((row) => row.sourceId === sourceId),
        sourceId,
      ).toBe(false);
    }
  });

  it('keeps substantive license revisions conflicting with materiality metadata', () => {
    for (const familyName of ['Montserrat', 'Playfair Display', 'Noto Sans SC']) {
      const matching = versions.filter(
        (version) =>
          familyNames.get(version.fontFamilyId) === familyName &&
          version.verificationStatus === 'conflicting',
      );
      expect(matching, familyName).toHaveLength(1);
      expect(matching[0].conflict, familyName).toMatchObject({
        type: 'license_revision',
        materiality: 'substantive',
      });
    }
  });
});
