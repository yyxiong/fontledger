import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { metrics, normalize, validate } from './commands.js';
import { ALL_SCHEMAS } from './schema.js';
import { getDataDir, setDataDir, sha256, writeJson } from './util.js';

const COMMIT = '9710da1eacb3be272583c3224dcb70f9da6eadbb';
const TEXT = 'shared OFL license text';

function candidate(name: string, sourceId: string): Record<string, unknown> {
  return {
    id: `cand_${sourceId}`,
    sourceId,
    name,
    licenseUrl: `https://example.com/${sourceId}/OFL.txt`,
    repositoryCommit: COMMIT,
    expectedLicense: 'OFL-1.1',
    status: 'confirmed',
    discoveredAt: '2026-12-03T00:00:00.000Z',
    evidenceIds: [`ev_${sha256(TEXT).slice(0, 24)}`],
  };
}

describe('curated alias registry', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-aliases-'));
    setDataDir(temp);
    await writeJson(join(temp, 'manifest.json'), {
      schemaVersion: '1.0',
      pipelineVersion: '0.1.0',
      lastCleanedAt: null,
      sourcesPinned: 0,
      records: {},
    });
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'inter-src',
        name: 'Inter',
        type: 'official_repository',
        licenseUrl: 'https://example.com/inter/OFL.txt',
        tags: [],
      },
      {
        id: 'roboto-src',
        name: 'Roboto',
        type: 'official_repository',
        licenseUrl: 'https://example.com/roboto/OFL.txt',
        tags: [],
      },
    ]);
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      candidate('Inter', 'inter-src'),
      candidate('Roboto', 'roboto-src'),
    ]);
    await writeJson(join(temp, 'evidence', `ev_${sha256(TEXT).slice(0, 24)}.json`), {
      id: `ev_${sha256(TEXT).slice(0, 24)}`,
      sourceId: 'inter-src',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/inter/OFL.txt',
      contentHash: sha256(TEXT),
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
  });

  afterEach(async () => {
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  async function readFamilies(): Promise<Array<Record<string, unknown>>> {
    const dir = join(temp, 'families');
    const files = (await readdir(dir)).sort();
    return Promise.all(files.map(async (file) => JSON.parse(await readFile(join(dir, file), 'utf8'))));
  }

  it('validates alias schema and rejects non-https sources', () => {
    const base = {
      alias: 'Inter Variable',
      family: 'Inter',
      kind: 'variable_package',
      sourceUrl: 'https://cdn.jsdelivr.net/npm/@fontsource-variable/inter/index.css',
      note: 'Fontsource package name.',
    };
    expect(ALL_SCHEMAS.aliases.safeParse(base).success).toBe(true);
    expect(
      ALL_SCHEMAS.aliases.safeParse({ ...base, sourceUrl: 'http://example.com/a.css' }).success,
    ).toBe(false);
    expect(ALL_SCHEMAS.aliases.safeParse({ ...base, kind: 'guess' }).success).toBe(false);
    expect(ALL_SCHEMAS.aliases.safeParse({ ...base, alias: '  ' }).success).toBe(false);
  });

  it('merges curated aliases into family records deterministically', async () => {
    await writeJson(join(temp, 'aliases.json'), [
      {
        alias: 'Inter Variable',
        family: 'Inter',
        kind: 'variable_package',
        sourceUrl: 'https://example.com/inter/index.css',
        note: 'Variable package family name.',
      },
      {
        alias: 'Inter Display',
        family: 'Inter',
        kind: 'legacy_name',
        sourceUrl: 'https://example.com/inter/legacy',
        note: 'Legacy family label.',
      },
    ]);

    await normalize();
    await metrics();
    const result = await validate();
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);

    const families = await readFamilies();
    const inter = families.find((item) => item.name === 'Inter');
    expect(inter?.aliases).toEqual(['Inter Display', 'Inter Variable']);
    const snapshot = JSON.stringify(families);

    await normalize();
    await normalize();
    expect(JSON.stringify(await readFamilies())).toBe(snapshot);
  });

  it('reports unknown family, self alias, name collisions and duplicates', async () => {
    await normalize();
    await writeJson(join(temp, 'aliases.json'), [
      {
        alias: 'Missing Family Variable',
        family: 'Missing Family',
        kind: 'variable_package',
        sourceUrl: 'https://example.com/a',
        note: 'Unknown family.',
      },
      {
        alias: 'Inter',
        family: 'Inter',
        kind: 'legacy_name',
        sourceUrl: 'https://example.com/b',
        note: 'Self alias.',
      },
      {
        alias: 'Roboto',
        family: 'Inter',
        kind: 'vendor_alias',
        sourceUrl: 'https://example.com/c',
        note: 'Collides with another family name.',
      },
      {
        alias: 'Shared Name',
        family: 'Inter',
        kind: 'vendor_alias',
        sourceUrl: 'https://example.com/d',
        note: 'First shared alias.',
      },
      {
        alias: 'shared name',
        family: 'Roboto',
        kind: 'vendor_alias',
        sourceUrl: 'https://example.com/e',
        note: 'Duplicate shared alias.',
      },
    ]);

    const result = await validate();
    const text = result.errors.join('\n');
    expect(result.ok).toBe(false);
    expect(text).toContain('references unknown family "Missing Family"');
    expect(text).toContain('duplicates family name Inter');
    expect(text).toContain('collides with family name Roboto');
    expect(text).toContain('duplicate alias "shared name"');
  });

  it('reports alias collisions with an existing family alias', async () => {
    await writeJson(join(temp, 'aliases.json'), [
      {
        alias: 'Inter Variable',
        family: 'Inter',
        kind: 'variable_package',
        sourceUrl: 'https://example.com/inter',
        note: 'Curated alias.',
      },
    ]);
    await normalize();
    const families = await readFamilies();
    const roboto = families.find((item) => item.name === 'Roboto') as Record<string, unknown>;
    roboto.aliases = ['Inter Variable'];
    await writeJson(join(temp, 'families', `${String(roboto.id)}.json`), roboto);

    const result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('alias "Inter Variable" collides with family');
  });
});
