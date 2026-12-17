import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discover, importFiles } from './commands.js';
import { getDataDir, setDataDir, sha256, stableId, writeJson } from './util.js';

const COMMIT = '9710da1eacb3be272583c3224dcb70f9da6eadbb';
const FONT_BYTES = Buffer.from('fake ttf payload');

function urlOf(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

function manifestRecipe(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'phase3-manifest',
    name: 'Phase 3 manifest',
    adapter: 'manifest',
    pinnedTag: 'phase3-2026-12',
    sourceType: 'package',
    expectedLicense: 'OFL-1.1',
    tags: ['phase3'],
    entries: [
      {
        name: 'Manifest Alpha',
        licenseUrl: 'https://example.com/licenses/alpha.txt',
        officialUrl: 'https://example.com/alpha',
        repositoryCommit: COMMIT,
        tags: [],
        checksumUrls: [],
        files: [
          {
            url: 'https://example.com/fonts/A-Regular.ttf',
            filename: 'A-Regular.ttf',
            path: 'A-Regular.ttf',
          },
        ],
      },
      {
        name: 'Manifest Beta',
        licenseUrl: 'https://example.com/licenses/beta.txt',
        officialUrl: 'https://example.com/beta',
        repositoryCommit: COMMIT,
        tags: [],
        checksumUrls: [],
        files: [],
        fileGapReason: 'pinned commit contains build sources only',
      },
    ],
    ...overrides,
  };
}

function versionRecord(
  name: string,
  sourceType: 'package' | 'official_repository' = 'package',
): { familyId: string; versionId: string; record: Record<string, unknown> } {
  const familyId = stableId('fam', [name.toLowerCase()]);
  const versionId = stableId('ver', [familyId, `commit:${COMMIT}`]);
  return {
    familyId,
    versionId,
    record: {
      id: versionId,
      fontFamilyId: familyId,
      version: null,
      repositoryCommit: COMMIT,
      sourceType,
      verificationStatus: 'needs_review',
      evidenceIds: [],
      createdAt: '2026-12-17T00:00:00.000Z',
    },
  };
}

describe('Phase 3 discover manifest files and gaps', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-phase3-discover-'));
    setDataDir(temp);
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'manual-files',
        name: 'Manual Files',
        foundry: 'Example',
        licenseUrl: 'https://example.com/manual-files/LICENSE.txt',
        repositoryUrl: 'https://github.com/acme/manual-files',
        officialUrl: 'https://example.com/manual-files',
        expectedLicense: 'OFL-1.1',
        tags: ['manual'],
        type: 'official_repository',
        version: '1.000',
      },
      {
        id: 'manual-gap',
        name: 'Manual Gap',
        foundry: 'Example',
        licenseUrl: 'https://example.com/manual-gap/LICENSE.txt',
        repositoryUrl: 'https://github.com/acme/manual-gap',
        officialUrl: 'https://example.com/manual-gap',
        expectedLicense: 'OFL-1.1',
        tags: ['manual'],
        type: 'official_repository',
        version: '1.000',
      },
    ]);
    await writeJson(join(temp, 'discovery.json'), {
      schemaVersion: 1,
      recipes: [manifestRecipe()],
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  it('propagates manifest files and fileGapReason while preserving manual file metadata', async () => {
    const filesCandidateId = stableId('cand', [
      'manual-files',
      'https://example.com/manual-files/LICENSE.txt',
    ]);
    const gapCandidateId = stableId('cand', [
      'manual-gap',
      'https://example.com/manual-gap/LICENSE.txt',
    ]);
    const alphaCandidateId = stableId('cand', [
      'phase3-manifest',
      'Manifest Alpha',
      'https://example.com/licenses/alpha.txt',
    ]);
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: alphaCandidateId,
        sourceId: 'phase3-manifest',
        name: 'Manifest Alpha',
        foundry: 'Example Foundry',
        licenseUrl: 'https://example.com/licenses/alpha.txt',
        repositoryCommit: COMMIT,
        version: null,
        expectedLicense: 'OFL-1.1',
        tags: [],
        status: 'confirmed',
        tier: 'deep',
        discoveredAt: '2026-12-01T00:00:00.000Z',
        fileGapReason: 'stale gap from an earlier manifest revision',
      },
      {
        id: filesCandidateId,
        sourceId: 'manual-files',
        name: 'Manual Files',
        licenseUrl: 'https://example.com/manual-files/LICENSE.txt',
        version: '1.000',
        expectedLicense: 'OFL-1.1',
        tags: ['manual'],
        status: 'confirmed',
        discoveredAt: '2026-12-01T00:00:00.000Z',
        files: [
          {
            url: 'https://example.com/manual-files/Manual-Regular.ttf',
            filename: 'Manual-Regular.ttf',
            path: 'Manual-Regular.ttf',
          },
        ],
      },
      {
        id: gapCandidateId,
        sourceId: 'manual-gap',
        name: 'Manual Gap',
        licenseUrl: 'https://example.com/manual-gap/LICENSE.txt',
        version: '1.000',
        expectedLicense: 'OFL-1.1',
        tags: ['manual'],
        status: 'confirmed',
        discoveredAt: '2026-12-01T00:00:00.000Z',
        fileGapReason: 'pinned commit has no binaries',
      },
    ]);

    await discover();
    const candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<Record<string, unknown>>;
    const byName = new Map(candidates.map((item) => [item.name, item]));
    expect(byName.get('Manifest Alpha')?.files).toEqual([
      {
        url: 'https://example.com/fonts/A-Regular.ttf',
        filename: 'A-Regular.ttf',
        path: 'A-Regular.ttf',
      },
    ]);
    expect(byName.get('Manifest Alpha')?.tier).toBe('deep');
    expect(byName.get('Manifest Alpha')?.foundry).toBe('Example Foundry');
    expect(byName.get('Manifest Alpha')?.fileGapReason).toBeUndefined();
    expect(byName.get('Manifest Beta')?.fileGapReason).toBe(
      'pinned commit contains build sources only',
    );
    expect(byName.get('Manifest Beta')?.files).toBeUndefined();
    expect(byName.get('Manual Files')?.files).toEqual([
      {
        url: 'https://example.com/manual-files/Manual-Regular.ttf',
        filename: 'Manual-Regular.ttf',
        path: 'Manual-Regular.ttf',
      },
    ]);
    expect(byName.get('Manual Gap')?.fileGapReason).toBe('pinned commit has no binaries');
  });

  it('records manifest gaps as explicit failures without fetching and rejects invalid pilots', async () => {
    const alpha = versionRecord('Manifest Alpha');
    const beta = versionRecord('Manifest Beta');
    await writeJson(join(temp, 'versions', `${alpha.versionId}.json`), alpha.record);
    await writeJson(join(temp, 'versions', `${beta.versionId}.json`), beta.record);
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_alpha',
        sourceId: 'phase3-manifest',
        name: 'Manifest Alpha',
        licenseUrl: 'https://example.com/licenses/alpha.txt',
        repositoryCommit: COMMIT,
        version: null,
        expectedLicense: 'OFL-1.1',
        tags: [],
        status: 'confirmed',
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'cand_beta',
        sourceId: 'phase3-manifest',
        name: 'Manifest Beta',
        licenseUrl: 'https://example.com/licenses/beta.txt',
        repositoryCommit: COMMIT,
        version: null,
        expectedLicense: 'OFL-1.1',
        tags: [],
        status: 'confirmed',
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = urlOf(input);
      if (url === 'https://example.com/fonts/A-Regular.ttf') {
        return new Response(FONT_BYTES, { status: 200 });
      }
      throw new Error(`unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await importFiles();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'file-import-report.json'), 'utf8'),
    ) as { failures: Array<{ versionId: string; family: string; reason: string }> };
    expect(report.failures).toEqual([
      {
        versionId: beta.versionId,
        family: 'Manifest Beta',
        reason: 'official file gap: pinned commit contains build sources only',
      },
    ]);

    const badPilot = join(temp, 'bad-pilot.json');
    await writeJson(badPilot, { schemaVersion: 1, entries: [] });
    await expect(importFiles({ catalogPilot: badPilot })).rejects.toThrow(
      /invalid catalog pilot/,
    );
  });
});

describe('Phase 3 incremental manifest import', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-phase3-incremental-'));
    setDataDir(temp);
    await writeJson(join(temp, 'sources.json'), []);
    const recipe = manifestRecipe({
      entries: [
        {
          name: 'Manifest Alpha',
          licenseUrl: 'https://example.com/licenses/alpha.txt',
          officialUrl: 'https://example.com/alpha',
          repositoryCommit: COMMIT,
          tags: [],
          checksumUrls: [],
          files: [
            {
              url: 'https://example.com/fonts/A-Regular.ttf',
              filename: 'A-Regular.ttf',
              path: 'A-Regular.ttf',
            },
            {
              url: 'https://example.com/fonts/A-Bold.ttf',
              filename: 'A-Bold.ttf',
              path: 'A-Bold.ttf',
            },
          ],
        },
      ],
    });
    await writeJson(join(temp, 'discovery.json'), {
      schemaVersion: 1,
      recipes: [recipe],
    });
    const alpha = versionRecord('Manifest Alpha');
    await writeJson(join(temp, 'versions', `${alpha.versionId}.json`), alpha.record);
    const regularId = stableId('file', [alpha.versionId, 'A-Regular.ttf']);
    await writeJson(join(temp, 'files', `${regularId}.json`), {
      id: regularId,
      fontVersionId: alpha.versionId,
      filename: 'A-Regular.ttf',
      format: 'ttf',
      sourceUrl: 'https://example.com/fonts/A-Regular.ttf',
      sha256: sha256('existing regular'),
      fileSize: 16,
    });
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_alpha',
        sourceId: 'phase3-manifest',
        name: 'Manifest Alpha',
        licenseUrl: 'https://example.com/licenses/alpha.txt',
        repositoryCommit: COMMIT,
        version: null,
        expectedLicense: 'OFL-1.1',
        tags: [],
        status: 'confirmed',
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  it('adds only missing files, preserves existing records, and skips on rerun', async () => {
    const fetched: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = urlOf(input);
      fetched.push(url);
      if (url === 'https://example.com/fonts/A-Bold.ttf') {
        return new Response(FONT_BYTES, { status: 200 });
      }
      throw new Error(`unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await importFiles();
    expect(fetched).toEqual(['https://example.com/fonts/A-Bold.ttf']);
    const stored = await readdir(join(temp, 'files'));
    expect(stored.sort()).toEqual(
      [
        `${stableId('file', [versionRecord('Manifest Alpha').versionId, 'A-Regular.ttf'])}.json`,
        `${stableId('file', [versionRecord('Manifest Alpha').versionId, 'A-Bold.ttf'])}.json`,
      ].sort(),
    );
    const regular = JSON.parse(
      await readFile(
        join(temp, 'files', `${stableId('file', [versionRecord('Manifest Alpha').versionId, 'A-Regular.ttf'])}.json`),
        'utf8',
      ),
    ) as Record<string, unknown>;
    expect(regular.sha256).toBe(sha256('existing regular'));
    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'file-import-report.json'), 'utf8'),
    ) as { skipped: number; recordsWritten: number; recordsTotal: number };
    expect(report).toMatchObject({ skipped: 0, recordsWritten: 1, recordsTotal: 2 });

    const rerunFetch = vi.fn();
    vi.stubGlobal('fetch', rerunFetch);
    await importFiles();
    expect(rerunFetch).not.toHaveBeenCalled();
    const rerunReport = JSON.parse(
      await readFile(join(temp, 'imports', 'file-import-report.json'), 'utf8'),
    ) as {
      skipped: number;
      recordsWritten: number;
      skips: Array<{ reason: string }>;
    };
    expect(rerunReport.skipped).toBe(1);
    expect(rerunReport.recordsWritten).toBe(0);
    expect(rerunReport.skips[0].reason).toBe('existing file records');
  });
});

describe('Phase 3 catalog explicit pilot import', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-phase3-pilot-'));
    setDataDir(temp);
    await writeJson(join(temp, 'sources.json'), []);
    await writeJson(join(temp, 'discovery.json'), { schemaVersion: 1, recipes: [] });
    const pilot = versionRecord('Pilot Sans');
    const other = versionRecord('Other Sans');
    await writeJson(join(temp, 'catalog', 'versions.json'), [
      pilot.record,
      other.record,
    ]);
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_pilot',
        sourceId: 'tree-scan',
        name: 'Pilot Sans',
        licenseUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/pilotsans/OFL.txt`,
        repositoryCommit: COMMIT,
        version: null,
        expectedLicense: 'OFL-1.1',
        tags: [],
        status: 'confirmed',
        tier: 'catalog',
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'cand_other',
        sourceId: 'tree-scan',
        name: 'Other Sans',
        licenseUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/othersans/OFL.txt`,
        repositoryCommit: COMMIT,
        version: null,
        expectedLicense: 'OFL-1.1',
        tags: [],
        status: 'confirmed',
        tier: 'catalog',
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  it('downloads only explicitly listed catalog files and records reproducible pilot metadata', async () => {
    const pilotPath = join(temp, 'catalog-file-pilot.json');
    const pilotUrl = `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/pilotsans/Pilot-Regular.ttf`;
    await writeJson(pilotPath, {
      schemaVersion: 1,
      generatedAt: '2026-12-17T00:00:00.000Z',
      selectionRule: 'Explicit test pilot',
      entries: [
        {
          candidateId: 'cand_pilot',
          candidateName: 'Pilot Sans',
          familyId: versionRecord('Pilot Sans').familyId,
          familyName: 'Pilot Sans',
          popularity: 11,
          reason: 'explicit test entry',
          files: [
            {
              url: pilotUrl,
              filename: 'Pilot-Regular.ttf',
              path: 'ofl/pilotsans/Pilot-Regular.ttf',
            },
          ],
        },
      ],
    });
    const fetched: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = urlOf(input);
        fetched.push(url);
        if (url === pilotUrl) return new Response(FONT_BYTES, { status: 200 });
        throw new Error(`unexpected request ${url}`);
      }),
    );

    await importFiles({ catalogPilot: pilotPath });
    expect(fetched).toEqual([pilotUrl]);
    const stored = await readdir(join(temp, 'files'));
    expect(stored).toEqual([
      `${stableId('file', [versionRecord('Pilot Sans').versionId, 'ofl/pilotsans/Pilot-Regular.ttf'])}.json`,
    ]);
    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'file-import-report.json'), 'utf8'),
    ) as {
      recordsWritten: number;
      recordsTotal: number;
      failures: unknown[];
      catalogPilot?: { familyNames: string[]; candidateIds: string[] };
    };
    expect(report).toMatchObject({
      recordsWritten: 1,
      recordsTotal: 1,
      failures: [],
      catalogPilot: {
        familyNames: ['Pilot Sans'],
        candidateIds: ['cand_pilot'],
      },
    });
  });
});
