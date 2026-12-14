import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enrich, metrics, normalize, promote, validate } from './commands.js';
import { getDataDir, setDataDir, sha256, writeJson } from './util.js';

const COMMIT = '9710da1eacb3be272583c3224dcb70f9da6eadbb';

const METADATA = {
  familyMetadataList: [
    {
      family: 'ABeeZee',
      category: 'Sans Serif',
      subsets: ['latin'],
      isNoto: false,
      defaultSort: 174,
    },
    {
      family: 'Noto Sans SC',
      category: 'Sans Serif',
      subsets: ['chinese-simplified', 'latin'],
      isNoto: true,
      defaultSort: 9,
    },
    {
      // 与 ABeeZee 标准化后同 key，用于碰撞检测；先到者保留。
      family: 'ABee Zee',
      category: 'Display',
      subsets: ['latin'],
      isNoto: false,
      defaultSort: 999,
    },
  ],
};

function metadataResponse(): Response {
  // 带 XSSI 前缀，验证客户端剥离逻辑。
  return new Response(`)]}'\n${JSON.stringify(METADATA)}`, {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function oflCandidate(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `cand_${name}`,
    sourceId: 'tree-scan',
    name,
    licenseUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/${name}/OFL.txt`,
    repositoryCommit: COMMIT,
    expectedLicense: 'OFL-1.1',
    tags: ['discovered'],
    status: 'queued',
    discoveredAt: '2026-12-03T00:00:00.000Z',
    ...overrides,
  };
}

describe('catalog enrich / promote', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-catalog-'));
    setDataDir(temp);
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      oflCandidate('abeezee'),
      oflCandidate('notosanssc'),
      oflCandidate('bigshouldersdisplay'),
      oflCandidate('notofl', { expectedLicense: 'Apache-2.0' }),
    ]);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  it('indexes matched candidates with display names, Noto URLs, tags and popularity', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => metadataResponse()));

    await enrich();
    const index = JSON.parse(
      await readFile(join(temp, 'imports', 'gf-metadata.json'), 'utf8'),
    ) as {
      families: Record<string, { name: string; officialUrl: string; popularity: number; tags: string[] }>;
      unmatched: string[];
    };

    expect(index.families.abeezee).toMatchObject({
      name: 'ABeeZee',
      officialUrl: 'https://fonts.google.com/specimen/ABeeZee',
      popularity: 174,
      tags: ['latin', 'sans-serif'],
    });
    expect(index.families.notosanssc).toMatchObject({
      name: 'Noto Sans SC',
      officialUrl: 'https://fonts.google.com/noto/specimen/Noto+Sans+SC',
      popularity: 9,
      tags: ['cjk', 'latin', 'sans-serif'],
    });
    expect(index.unmatched).toContain('bigshouldersdisplay');
    expect(index.unmatched).not.toContain('abeezee');
  });

  it('reuses the cached index when the metadata endpoint fails', async () => {
    const cached = {
      source: 'https://fonts.google.com/metadata/fonts',
      fetchedAt: '2026-12-01T00:00:00.000Z',
      families: {
        abeezee: {
          name: 'ABeeZee',
          officialUrl: 'https://fonts.google.com/specimen/ABeeZee',
          popularity: 174,
          tags: ['latin', 'sans-serif'],
        },
      },
      unmatched: ['bigshouldersdisplay', 'notosanssc', 'notofl'],
    };
    await writeJson(join(temp, 'imports', 'gf-metadata.json'), cached);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })));

    await enrich();
    const after = JSON.parse(
      await readFile(join(temp, 'imports', 'gf-metadata.json'), 'utf8'),
    ) as { fetchedAt: string };
    expect(after.fetchedAt).toBe(cached.fetchedAt);
  });

  it('does not promote a family already covered by a deep candidate', async () => {
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_deep_abeezee',
        sourceId: 'gf-abeezee',
        name: 'ABeeZee',
        licenseUrl: 'https://example.com/abeezee/OFL.txt',
        expectedLicense: 'OFL-1.1',
        status: 'confirmed',
        discoveredAt: '2026-12-03T00:00:00.000Z',
      },
      oflCandidate('abeezee'),
      oflCandidate('notosanssc'),
    ]);
    vi.stubGlobal('fetch', vi.fn(async () => metadataResponse()));
    await enrich();
    await promote(['--all']);

    const candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<{ name: string; status?: string; tier?: string }>;
    const byName = new Map(candidates.map((item) => [item.name, item]));
    expect(byName.get('abeezee')).toMatchObject({ status: 'queued' });
    expect(byName.get('notosanssc')).toMatchObject({ status: 'confirmed', tier: 'catalog' });

    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'promotion-report.json'), 'utf8'),
    ) as { skipped: { alreadyDeep: number } };
    expect(report.skipped.alreadyDeep).toBe(1);
  });

  it('promotes only matched OFL candidates, ordered by popularity and batchable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => metadataResponse()));
    await enrich();

    await promote(['--batch', '1']);
    let candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<{ name: string; status?: string; tier?: string }>;
    const byName = new Map(candidates.map((item) => [item.name, item]));
    expect(byName.get('notosanssc')).toMatchObject({ status: 'confirmed', tier: 'catalog' });
    expect(byName.get('abeezee')?.status).toBe('queued');

    await promote(['--all']);
    candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<{ name: string; status?: string; tier?: string }>;
    const final = new Map(candidates.map((item) => [item.name, item]));
    expect(final.get('abeezee')).toMatchObject({ status: 'confirmed', tier: 'catalog' });
    expect(final.get('bigshouldersdisplay')?.status).toBe('queued');
    expect(final.get('notofl')?.status).toBe('queued');

    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'promotion-report.json'), 'utf8'),
    ) as { promoted: number; unmatched: string[] };
    expect(report.promoted).toBe(1);
    expect(report.unmatched).toContain('bigshouldersdisplay');
  });
});

describe('catalog bundle storage', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-bundle-'));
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
        id: 'deep-src',
        name: 'Deep Sans',
        type: 'official_repository',
        licenseUrl: 'https://example.com/deep/OFL.txt',
        tags: [],
      },
      {
        id: 'tree-scan',
        name: 'Google Fonts',
        type: 'package',
        licenseUrl: 'https://example.com/OFL.txt',
        tags: [],
      },
    ]);
    await writeJson(join(temp, 'imports', 'gf-metadata.json'), {
      source: 'https://fonts.google.com/metadata/fonts',
      fetchedAt: '2026-12-01T00:00:00.000Z',
      families: {
        abeezee: {
          name: 'ABeeZee',
          officialUrl: 'https://fonts.google.com/specimen/ABeeZee',
          popularity: 42,
          tags: ['latin', 'sans-serif'],
        },
      },
      unmatched: [],
    });
  });

  afterEach(async () => {
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  async function seedMixed(): Promise<void> {
    const deepText = 'deep license text';
    const catalogText = 'catalog license text';
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_deep',
        sourceId: 'deep-src',
        name: 'Deep Sans',
        licenseUrl: 'https://example.com/deep/OFL.txt',
        repositoryCommit: COMMIT,
        expectedLicense: 'OFL-1.1',
        tags: ['curated'],
        discoveredAt: '2026-12-03T00:00:00.000Z',
        evidenceIds: [`ev_${sha256(deepText).slice(0, 24)}`],
      },
      {
        ...oflCandidate('abeezee'),
        status: 'confirmed',
        tier: 'catalog',
        evidenceIds: [`ev_${sha256(catalogText).slice(0, 24)}`],
      },
    ]);
    for (const [text, sourceId] of [
      [deepText, 'deep-src'],
      [catalogText, 'tree-scan'],
    ] as const) {
      await writeJson(join(temp, 'evidence', `ev_${sha256(text).slice(0, 24)}.json`), {
        id: `ev_${sha256(text).slice(0, 24)}`,
        sourceId,
        sourceType: 'license_file',
        sourceUrl: 'https://example.com/OFL.txt',
        contentHash: sha256(text),
        retrievedAt: '2026-12-03T00:00:00.000Z',
        verifiedAt: null,
        verificationStatus: 'community_submitted',
        textStorage: 'external_only',
        rights: 'third-party-original',
      });
    }
  }

  it('splits deep files from catalog bundles and applies metadata', async () => {
    await seedMixed();
    await normalize();

    const deepFamilyFiles = await readdir(join(temp, 'families'));
    expect(deepFamilyFiles).toHaveLength(1);
    const catalogFamilies = JSON.parse(
      await readFile(join(temp, 'catalog', 'families.json'), 'utf8'),
    ) as Array<Record<string, unknown>>;
    expect(catalogFamilies).toHaveLength(1);
    expect(catalogFamilies[0]).toMatchObject({
      name: 'ABeeZee',
      normalizedName: 'abeezee',
      tier: 'catalog',
      officialUrl: 'https://fonts.google.com/specimen/ABeeZee',
      popularity: 42,
      aliases: ['abeezee'],
      tags: ['discovered', 'latin', 'sans-serif'],
    });

    const catalogVersions = JSON.parse(
      await readFile(join(temp, 'catalog', 'versions.json'), 'utf8'),
    ) as unknown[];
    const catalogRules = JSON.parse(
      await readFile(join(temp, 'catalog', 'usage-rules.json'), 'utf8'),
    ) as unknown[];
    expect(catalogVersions).toHaveLength(1);
    expect(catalogRules).toHaveLength(11);
    expect((await readdir(join(temp, 'versions'))).length).toBe(1);
    expect((await readdir(join(temp, 'usage-rules'))).length).toBe(11);

    await metrics();
    const result = await validate();
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('is reproducible when catalog bundles are re-read as previous records', async () => {
    await seedMixed();
    await normalize();
    const snapshot = async (): Promise<string[]> => {
      const out: string[] = [];
      for (const file of ['catalog/families.json', 'catalog/versions.json', 'catalog/usage-rules.json']) {
        out.push(await readFile(join(temp, file), 'utf8'));
      }
      for (const dir of ['families', 'versions', 'usage-rules']) {
        for (const file of (await readdir(join(temp, dir))).sort()) {
          out.push(await readFile(join(temp, dir, file), 'utf8'));
        }
      }
      return out;
    };
    const first = await snapshot();
    await normalize();
    expect(await snapshot()).toEqual(first);
  });

  it('rejects duplicate normalized family names', async () => {
    await writeJson(join(temp, 'imports', 'gf-metadata.json'), {
      source: 'https://fonts.google.com/metadata/fonts',
      fetchedAt: '2026-12-01T00:00:00.000Z',
      families: {
        abeezee: {
          name: 'ABeeZee',
          officialUrl: 'https://fonts.google.com/specimen/ABeeZee',
          popularity: 42,
          tags: [],
        },
        abeezee2: {
          name: 'ABeeZee',
          officialUrl: 'https://fonts.google.com/specimen/ABeeZee',
          popularity: 43,
          tags: [],
        },
      },
      unmatched: [],
    });
    const text = 'shared license';
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        ...oflCandidate('abeezee'),
        status: 'confirmed',
        tier: 'catalog',
        evidenceIds: [`ev_${sha256(text).slice(0, 24)}`],
      },
      {
        ...oflCandidate('abeezee2'),
        status: 'confirmed',
        tier: 'catalog',
        evidenceIds: [`ev_${sha256(text).slice(0, 24)}`],
      },
    ]);
    await writeJson(join(temp, 'evidence', `ev_${sha256(text).slice(0, 24)}.json`), {
      id: `ev_${sha256(text).slice(0, 24)}`,
      sourceId: 'tree-scan',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/OFL.txt',
      contentHash: sha256(text),
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
    await normalize();
    await metrics();
    const result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('duplicate normalizedName');
  });

  it('requires officialUrl and popularity on catalog families', async () => {
    await rm(join(temp, 'imports', 'gf-metadata.json'));
    const text = 'license without metadata';
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        ...oflCandidate('abeezee'),
        status: 'confirmed',
        tier: 'catalog',
        evidenceIds: [`ev_${sha256(text).slice(0, 24)}`],
      },
    ]);
    await writeJson(join(temp, 'evidence', `ev_${sha256(text).slice(0, 24)}.json`), {
      id: `ev_${sha256(text).slice(0, 24)}`,
      sourceId: 'tree-scan',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/OFL.txt',
      contentHash: sha256(text),
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
    await normalize();
    await metrics();
    const result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('catalog requires officialUrl');
    expect(result.errors.join('\n')).toContain('catalog requires popularity');
  });
});
