import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  admit,
  discover,
  importFiles,
  monitor,
  normalize,
  validate,
} from './commands.js';
import { getDataDir, setDataDir, sha256, stableId, writeJson } from './util.js';

const COMMIT = '9710da1eacb3be272583c3224dcb70f9da6eadbb';
const OLD_COMMIT = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const FONT_BYTES = Buffer.from('fake ttf payload');

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function urlOf(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

function treeRecipe(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'custom-tree',
    name: 'Custom tree scan',
    adapter: 'github-tree',
    repositoryUrl: 'https://github.com/acme/fonts',
    pinnedCommit: COMMIT,
    include: ['^fonts/[^/]+/LICENSE\\.txt$'],
    exclude: ['^fonts/old/'],
    licenseFiles: ['LICENSE.txt'],
    nameRule: { regex: '^fonts/([^/]+)/LICENSE\\.txt$' },
    tags: ['custom-source'],
    expectedLicense: 'OFL-1.1',
    ...overrides,
  };
}

function manifestRecipe(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'reviewed-manifest',
    name: 'Reviewed manifest',
    adapter: 'manifest',
    pinnedTag: 'manifest-2026-12',
    sourceType: 'package',
    expectedLicense: 'OFL-1.1',
    tags: ['reviewed'],
    entries: [
      {
        name: 'Manifest Alpha',
        licenseUrl: 'https://example.com/licenses/alpha.txt',
        officialUrl: 'https://example.com/alpha',
        repositoryCommit: COMMIT,
        tags: ['alpha'],
        files: [
          {
            url: 'https://example.com/fonts/A-Regular.ttf',
            filename: 'A-Regular.ttf',
            path: 'A-Regular.ttf',
          },
          {
            url: 'https://example.com/fonts/A-Italic.ttf',
            filename: 'A-Italic.ttf',
            path: 'A-Italic.ttf',
          },
          {
            url: 'https://example.com/fonts/README.txt',
            filename: 'README.txt',
            path: 'README.txt',
          },
        ],
        checksumUrls: ['https://example.com/fonts/SHA256SUMS.txt'],
      },
      {
        name: 'Manifest Beta',
        licenseUrl: 'https://example.com/licenses/beta.txt',
        tags: [],
        files: [],
      },
    ],
    ...overrides,
  };
}

function discoveryFile(recipes: Array<Record<string, unknown>>): Record<string, unknown> {
  return { schemaVersion: 1, recipes };
}

describe('Phase 1 discovery recipes', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-phase1-disc-'));
    setDataDir(temp);
    await writeJson(join(temp, 'sources.json'), []);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    setDataDir(original);
  });

  async function cleanup(): Promise<void> {
    await rm(temp, { recursive: true, force: true });
  }

  it('github-tree recipe applies include/exclude/license/name rules and preserves identity state', async () => {
    await writeJson(join(temp, 'discovery.json'), discoveryFile([treeRecipe()]));
    const candidateId = stableId('cand', ['custom-tree', 'fonts/acme/LICENSE.txt']);
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: candidateId,
        sourceId: 'custom-tree',
        name: 'acme',
        licenseUrl: `https://raw.githubusercontent.com/acme/fonts/${OLD_COMMIT}/fonts/acme/LICENSE.txt`,
        repositoryCommit: OLD_COMMIT,
        expectedLicense: 'OFL-1.1',
        tags: ['old-tag'],
        status: 'confirmed',
        evidenceIds: ['ev_keep'],
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
    const fetchMock = vi.fn(async (_input: string | URL | Request) =>
      jsonResponse({
        sha: COMMIT,
        tree: [
          { path: 'fonts/acme/LICENSE.txt', type: 'blob' },
          { path: 'fonts/acme/README.md', type: 'blob' },
          { path: 'fonts/acme/OFL.txt', type: 'blob' },
          { path: 'fonts/old/LICENSE.txt', type: 'blob' },
          { path: 'fonts/bravo/LICENSE.txt', type: 'blob' },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await discover();
    const candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<Record<string, unknown>>;
    expect(candidates.map((item) => item.name).sort()).toEqual(['acme', 'bravo']);
    expect(candidates).toHaveLength(2);
    const acme = candidates.find((item) => item.name === 'acme')!;
    expect(acme).toMatchObject({
      id: candidateId,
      sourceId: 'custom-tree',
      status: 'confirmed',
      repositoryCommit: COMMIT,
      licenseUrl: `https://raw.githubusercontent.com/acme/fonts/${COMMIT}/fonts/acme/LICENSE.txt`,
      discoveredAt: '2026-12-01T00:00:00.000Z',
      evidenceIds: ['ev_keep'],
    });
    expect(acme.tags).toEqual(expect.arrayContaining(['custom-source', 'old-tag']));
    const bravo = candidates.find((item) => item.name === 'bravo')!;
    expect(bravo).toMatchObject({
      status: 'queued',
      expectedLicense: 'OFL-1.1',
      tags: ['custom-source'],
    });
    expect(await readdir(join(temp, 'imports'))).toContain(
      'discover-cache-custom-tree.json',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(urlOf(fetchMock.mock.calls[0][0] as string)).toContain(
      `https://api.github.com/repos/acme/fonts/git/trees/${COMMIT}?recursive=1`,
    );

    await discover();
    const again = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<Record<string, unknown>>;
    expect(again).toEqual(candidates);
    await cleanup();
  });

  it('github-release recipe derives files/checksums from pinned tag assets without auto-follow', async () => {
    await writeJson(
      join(temp, 'discovery.json'),
      discoveryFile([
        {
          id: 'acme-release',
          name: 'Acme release',
          adapter: 'github-release',
          repositoryUrl: 'https://github.com/acme/fonts',
          pinnedTag: 'v1.2.3',
          familyName: 'Acme Sans',
          licenseFiles: ['LICENSE.txt'],
          checksumFiles: ['SHA256SUMS.txt'],
          tags: ['release'],
          expectedLicense: 'OFL-1.1',
          fileRules: { include: ['\\.(ttf|otf)$'], exclude: ['[Ii]talic'] },
        },
      ]),
    );
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = urlOf(input);
      expect(url).toBe('https://api.github.com/repos/acme/fonts/releases/tags/v1.2.3');
      return jsonResponse({
        tag_name: 'v1.2.3',
        assets: [
          {
            name: 'AcmeSans-Regular.ttf',
            browser_download_url:
              'https://github.com/acme/fonts/releases/download/v1.2.3/AcmeSans-Regular.ttf',
            size: 10,
          },
          {
            name: 'AcmeSans-Italic.ttf',
            browser_download_url:
              'https://github.com/acme/fonts/releases/download/v1.2.3/AcmeSans-Italic.ttf',
            size: 10,
          },
          {
            name: 'LICENSE.txt',
            browser_download_url:
              'https://github.com/acme/fonts/releases/download/v1.2.3/LICENSE.txt',
            size: 10,
          },
          {
            name: 'SHA256SUMS.txt',
            browser_download_url:
              'https://github.com/acme/fonts/releases/download/v1.2.3/SHA256SUMS.txt',
            size: 10,
          },
          {
            name: 'unsafe.ttf',
            browser_download_url: 'http://example.com/unsafe.ttf',
            size: 10,
          },
        ],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await discover();
    const candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<Record<string, unknown>>;
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      sourceId: 'acme-release',
      name: 'Acme Sans',
      licenseUrl: 'https://github.com/acme/fonts/releases/download/v1.2.3/LICENSE.txt',
      status: 'queued',
      expectedLicense: 'OFL-1.1',
      tags: ['release'],
    });
    expect(candidates[0].files).toEqual([
      {
        url: 'https://github.com/acme/fonts/releases/download/v1.2.3/AcmeSans-Regular.ttf',
        filename: 'AcmeSans-Regular.ttf',
        path: 'AcmeSans-Regular.ttf',
      },
    ]);
    expect(candidates[0].checksumUrls).toEqual([
      'https://github.com/acme/fonts/releases/download/v1.2.3/SHA256SUMS.txt',
    ]);
    expect(fetchMock.mock.calls.every(([arg]) => !urlOf(arg as string).includes('releases/latest'))).toBe(
      true,
    );
    expect(await readFile(join(temp, 'discovery.json'), 'utf8')).toContain('v1.2.3');
    await cleanup();
  });

  it('github-release failure preserves existing recipe candidates', async () => {
    await writeJson(
      join(temp, 'discovery.json'),
      discoveryFile([
        {
          id: 'acme-release',
          name: 'Acme release',
          adapter: 'github-release',
          repositoryUrl: 'https://github.com/acme/fonts',
          pinnedTag: 'v1.2.3',
          licenseFiles: ['LICENSE.txt'],
          tags: ['release'],
        },
      ]),
    );
    const existing = [
      {
        id: 'cand_existing_release',
        sourceId: 'acme-release',
        name: 'Acme Sans',
        licenseUrl:
          'https://github.com/acme/fonts/releases/download/v1.2.3/LICENSE.txt',
        status: 'queued',
        tags: ['release'],
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    await writeJson(join(temp, 'imports', 'candidates.json'), existing);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })));

    await discover();
    const candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<Record<string, unknown>>;
    expect(candidates).toEqual(existing);
    await cleanup();
  });

  it('manifest recipe accepts reviewed entries only, filters files, and needs no network', async () => {
    await writeJson(
      join(temp, 'discovery.json'),
      discoveryFile([
        manifestRecipe({
          fileRules: { include: ['\\.ttf$'], exclude: ['[Ii]talic'] },
          tags: ['manifest'],
          entries: [
            {
              name: 'Manifest Alpha',
              licenseUrl: 'https://example.com/licenses/alpha.txt',
              officialUrl: 'https://example.com/alpha',
              repositoryCommit: COMMIT,
              tags: ['alpha'],
              files: [
                {
                  url: 'https://example.com/fonts/A-Regular.ttf',
                  filename: 'A-Regular.ttf',
                  path: 'A-Regular.ttf',
                },
                {
                  url: 'https://example.com/fonts/A-Italic.ttf',
                  filename: 'A-Italic.ttf',
                  path: 'A-Italic.ttf',
                },
                {
                  url: 'https://example.com/fonts/A.otf',
                  filename: 'A.otf',
                  path: 'A.otf',
                },
              ],
              checksumUrls: ['https://example.com/fonts/SHA256SUMS.txt'],
            },
          ],
        }),
      ]),
    );
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await discover();
    const candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<Record<string, unknown>>;
    expect(fetchMock).not.toHaveBeenCalled();
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      sourceId: 'reviewed-manifest',
      name: 'Manifest Alpha',
      licenseUrl: 'https://example.com/licenses/alpha.txt',
      officialUrl: 'https://example.com/alpha',
      status: 'queued',
      expectedLicense: 'OFL-1.1',
      tags: ['alpha', 'manifest'],
      checksumUrls: ['https://example.com/fonts/SHA256SUMS.txt'],
    });
    expect(candidates[0].files).toEqual([
      {
        url: 'https://example.com/fonts/A-Regular.ttf',
        filename: 'A-Regular.ttf',
        path: 'A-Regular.ttf',
      },
    ]);
    await cleanup();
  });

  it('validate rejects invalid manifest URLs/credentials and duplicate recipe ids', async () => {
    await writeJson(join(temp, 'imports', 'candidates.json'), []);
    await writeJson(
      join(temp, 'discovery.json'),
      discoveryFile([
        manifestRecipe({
          entries: [
            {
              name: 'Bad HTTP',
              licenseUrl: 'http://example.com/license.txt',
              files: [],
            },
          ],
        }),
      ]),
    );
    const insecure = await validate();
    expect(insecure.ok).toBe(false);
    expect(
      insecure.errors.some(
        (error) =>
          error.includes('discovery.json: schema error') &&
          error.includes('public credential-free HTTPS URL'),
      ),
    ).toBe(true);

    await writeJson(
      join(temp, 'discovery.json'),
      discoveryFile([
        manifestRecipe({
          entries: [
            {
              name: 'Creds',
              licenseUrl: 'https://user:pass@example.com/license.txt',
              files: [],
            },
          ],
        }),
      ]),
    );
    const credentials = await validate();
    expect(credentials.ok).toBe(false);
    expect(
      credentials.errors.some((error) => error.includes('discovery.json: schema error')),
    ).toBe(true);

    await writeJson(
      join(temp, 'discovery.json'),
      discoveryFile([manifestRecipe(), manifestRecipe()]),
    );
    const duplicate = await validate();
    expect(duplicate.ok).toBe(false);
    expect(
      duplicate.errors.some((error) => error.includes('duplicate recipe id')),
    ).toBe(true);
    await cleanup();
  });
});

describe('Phase 1 admit command', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-phase1-admit-'));
    setDataDir(temp);
    await writeJson(join(temp, 'sources.json'), []);
    await writeJson(join(temp, 'discovery.json'), discoveryFile([manifestRecipe()]));
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_alpha',
        sourceId: 'reviewed-manifest',
        name: 'Manifest Alpha',
        licenseUrl: 'https://example.com/licenses/alpha.txt',
        repositoryCommit: COMMIT,
        version: null,
        expectedLicense: 'OFL-1.1',
        tags: ['reviewed'],
        status: 'queued',
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'cand_beta',
        sourceId: 'reviewed-manifest',
        name: 'Manifest Beta',
        licenseUrl: 'https://example.com/licenses/beta.txt',
        version: null,
        expectedLicense: 'OFL-1.1',
        tags: [],
        status: 'queued',
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'cand_done',
        sourceId: 'reviewed-manifest',
        name: 'Done Sans',
        licenseUrl: 'https://example.com/licenses/done.txt',
        status: 'confirmed',
        tags: [],
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
  });

  afterEach(async () => {
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  function admission(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      candidateId: 'cand_alpha',
      foundry: 'Acme Foundry',
      officialUrl: 'https://example.com/alpha-foundry',
      version: '1.2',
      expectedLicense: 'OFL-1.1',
      aliases: ['Alpha Display'],
      tags: ['admitted'],
      ...overrides,
    };
  }

  async function runAdmit(admissions: Array<Record<string, unknown>>) {
    const path = join(temp, 'admissions.json');
    await writeJson(path, { schemaVersion: 1, admissions });
    return admit(path);
  }

  it('promotes queued candidates to confirmed/deep, records report, and leaves rules untouched', async () => {
    const rulePath = join(temp, 'usage-rules', 'rule_sentinel.json');
    await writeJson(rulePath, { id: 'rule_sentinel', status: 'allowed' });
    const beforeRule = await readFile(rulePath, 'utf8');

    const report = await runAdmit([admission()]);
    expect(report.schemaVersion).toBe(1);
    expect(report.admissions).toEqual([
      {
        candidateId: 'cand_alpha',
        name: 'Manifest Alpha',
        sourceId: 'reviewed-manifest',
        foundry: 'Acme Foundry',
        officialUrl: 'https://example.com/alpha-foundry',
        version: '1.2',
        expectedLicense: 'OFL-1.1',
        aliases: ['Alpha Display'],
        tags: ['admitted', 'reviewed'],
      },
    ]);
    const candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<Record<string, unknown>>;
    expect(candidates.find((item) => item.id === 'cand_alpha')).toMatchObject({
      status: 'confirmed',
      tier: 'deep',
      foundry: 'Acme Foundry',
      officialUrl: 'https://example.com/alpha-foundry',
      version: '1.2',
      expectedLicense: 'OFL-1.1',
      aliases: ['Alpha Display'],
    });
    expect(candidates.find((item) => item.id === 'cand_beta')?.status).toBe('queued');
    const storedReport = JSON.parse(
      await readFile(join(temp, 'imports', 'admission-report.json'), 'utf8'),
    ) as { admissions: unknown[] };
    expect(storedReport.admissions).toEqual(report.admissions);
    expect(await readFile(rulePath, 'utf8')).toBe(beforeRule);
  });

  it('accepts MIT as a supported admission license', async () => {
    const report = await runAdmit([
      admission({
        candidateId: 'cand_beta',
        expectedLicense: 'MIT',
        aliases: [],
        tags: ['mit'],
      }),
    ]);
    expect(report.admissions[0]).toMatchObject({
      candidateId: 'cand_beta',
      expectedLicense: 'MIT',
    });
  });

  it('accepts pinned github-tree candidates whose commit and URL match the recipe', async () => {
    await writeJson(
      join(temp, 'discovery.json'),
      discoveryFile([
        treeRecipe(),
        manifestRecipe(),
      ]),
    );
    const candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<Record<string, unknown>>;
    candidates.push({
      id: 'cand_tree',
      sourceId: 'custom-tree',
      name: 'Tree Font',
      licenseUrl: `https://raw.githubusercontent.com/acme/fonts/${COMMIT}/fonts/tree/LICENSE.txt`,
      repositoryCommit: COMMIT,
      version: null,
      expectedLicense: 'OFL-1.1',
      tags: ['custom-source'],
      status: 'queued',
      discoveredAt: '2026-12-01T00:00:00.000Z',
    });
    await writeJson(join(temp, 'imports', 'candidates.json'), candidates);

    const report = await runAdmit([
      admission({
        candidateId: 'cand_tree',
        foundry: 'Tree Foundry',
        officialUrl: 'https://example.com/tree',
        version: null,
      }),
    ]);
    expect(report.admissions[0]).toMatchObject({
      candidateId: 'cand_tree',
      name: 'Tree Font',
      version: null,
    });
  });

  it('rejects invalid admissions before mutating candidates', async () => {
    const candidatesPath = join(temp, 'imports', 'candidates.json');
    const before = await readFile(candidatesPath, 'utf8');

    const expectRejected = async (
      admissions: Array<Record<string, unknown>>,
      pattern: RegExp,
    ): Promise<void> => {
      await expect(runAdmit(admissions)).rejects.toThrow(pattern);
      expect(await readFile(candidatesPath, 'utf8')).toBe(before);
    };

    await expectRejected([admission({ candidateId: 'cand_missing' })], /unknown candidate/);
    await expectRejected([admission({ candidateId: 'cand_done' })], /not queued/);
    await expectRejected([admission({ candidateId: 'cand_alpha', expectedLicense: 'GPL-3.0' })], /invalid admission input/);
    await expectRejected(
      [admission({ candidateId: 'cand_alpha', version: 'a'.repeat(40) })],
      /invalid admission input/,
    );
    await expectRejected(
      [admission({ candidateId: 'cand_alpha', officialUrl: 'http://example.com/a' })],
      /invalid admission input/,
    );
    await expectRejected(
      [admission({ candidateId: 'cand_alpha', officialUrl: 'https://user:pass@example.com/a' })],
      /invalid admission input/,
    );
    await expectRejected(
      [admission({ candidateId: 'cand_alpha' }), admission({ candidateId: 'cand_alpha' })],
      /invalid admission input/,
    );
    // 同一批次中后一条无效时，前一条也不得被部分应用。
    await expectRejected(
      [admission({ candidateId: 'cand_alpha' }), admission({ candidateId: 'cand_done' })],
      /not queued/,
    );

    await expectRejected(
      [admission({ candidateId: 'cand_beta', aliases: ['Manifest Beta'] })],
      /alias "Manifest Beta" duplicates family name/,
    );

    // 不匹配受审清单条目的 licenseUrl。
    const tampered = JSON.parse(before) as Array<Record<string, unknown>>;
    tampered.find((item) => item.id === 'cand_alpha')!.licenseUrl =
      'https://example.com/licenses/evil.txt';
    await writeJson(candidatesPath, tampered);
    const tamperedBefore = await readFile(candidatesPath, 'utf8');
    await expect(runAdmit([admission()])).rejects.toThrow(
      /not present in the reviewed manifest/,
    );
    expect(await readFile(candidatesPath, 'utf8')).toBe(tamperedBefore);
  });

  it('rejects stale recipe pins, missing recipes, existing family names and alias collisions', async () => {
    const candidatesPath = join(temp, 'imports', 'candidates.json');
    const candidates = JSON.parse(await readFile(candidatesPath, 'utf8')) as Array<
      Record<string, unknown>
    >;
    candidates.push({
      id: 'cand_stale',
      sourceId: 'custom-tree',
      name: 'Stale Tree',
      licenseUrl: `https://raw.githubusercontent.com/acme/fonts/${OLD_COMMIT}/fonts/stale/LICENSE.txt`,
      repositoryCommit: OLD_COMMIT,
      version: null,
      expectedLicense: 'OFL-1.1',
      tags: [],
      status: 'queued',
      discoveredAt: '2026-12-01T00:00:00.000Z',
    });
    candidates.push({
      id: 'cand_orphan',
      sourceId: 'no-recipe',
      name: 'Orphan Sans',
      licenseUrl: 'https://example.com/licenses/orphan.txt',
      version: null,
      expectedLicense: 'OFL-1.1',
      tags: [],
      status: 'queued',
      discoveredAt: '2026-12-01T00:00:00.000Z',
    });
    await writeJson(join(temp, 'discovery.json'), discoveryFile([treeRecipe(), manifestRecipe()]));
    await writeJson(candidatesPath, candidates);
    await writeJson(join(temp, 'families', 'fam_existing.json'), {
      id: 'fam_existing',
      name: 'Taken Sans',
      normalizedName: 'taken sans',
      aliases: ['Alpha Alias'],
      tags: [],
      rights: 'own-cc0',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    const before = await readFile(candidatesPath, 'utf8');

    await expect(runAdmit([admission({ candidateId: 'cand_stale' })])).rejects.toThrow(
      /stale/,
    );
    expect(await readFile(candidatesPath, 'utf8')).toBe(before);

    await expect(runAdmit([admission({ candidateId: 'cand_orphan' })])).rejects.toThrow(
      /missing discovery recipe/,
    );
    expect(await readFile(candidatesPath, 'utf8')).toBe(before);

    await expect(
      runAdmit([admission({ candidateId: 'cand_beta', aliases: ['Taken Sans'] })]),
    ).rejects.toThrow(/alias "Taken Sans" conflicts/);
    expect(await readFile(candidatesPath, 'utf8')).toBe(before);

    await expect(
      runAdmit([admission({ candidateId: 'cand_beta', aliases: ['alpha alias'] })]),
    ).rejects.toThrow(/alias "alpha alias" conflicts/);
    expect(await readFile(candidatesPath, 'utf8')).toBe(before);

    candidates.push({
      id: 'cand_taken',
      sourceId: 'reviewed-manifest',
      name: 'Taken Sans',
      licenseUrl: 'https://example.com/licenses/taken.txt',
      version: null,
      expectedLicense: 'OFL-1.1',
      tags: [],
      status: 'queued',
      discoveredAt: '2026-12-01T00:00:00.000Z',
    });
    const recipe = manifestRecipe({
      entries: [
        ...(manifestRecipe().entries as Array<Record<string, unknown>>),
        {
          name: 'Taken Sans',
          licenseUrl: 'https://example.com/licenses/taken.txt',
          files: [],
        },
      ],
    });
    await writeJson(join(temp, 'discovery.json'), discoveryFile([recipe]));
    await writeJson(candidatesPath, candidates);
    const collisionBefore = await readFile(candidatesPath, 'utf8');
    await expect(
      runAdmit([admission({ candidateId: 'cand_taken', aliases: [] })]),
    ).rejects.toThrow(/normalized name conflicts with an existing family/);
    expect(await readFile(candidatesPath, 'utf8')).toBe(collisionBefore);
  });

  it('validate accepts candidates pointing at recipe sourceIds and checks admission report consistency', async () => {
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_alpha',
        sourceId: 'reviewed-manifest',
        name: 'Manifest Alpha',
        licenseUrl: 'https://example.com/licenses/alpha.txt',
        repositoryCommit: COMMIT,
        expectedLicense: 'OFL-1.1',
        tags: [],
        status: 'queued',
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
    await runAdmit([admission({ aliases: [], tags: [] })]);
    const ok = await validate();
    expect(ok.ok).toBe(true);

    await writeJson(join(temp, 'imports', 'admission-report.json'), {
      schemaVersion: 1,
      generatedAt: '2026-12-01T00:00:00.000Z',
      admissions: [
        {
          candidateId: 'cand_alpha',
          name: 'Manifest Alpha',
          sourceId: 'reviewed-manifest',
          foundry: 'Acme Foundry',
          officialUrl: 'https://example.com/alpha-foundry',
          version: '1.2',
          expectedLicense: 'OFL-1.1',
          aliases: [],
          tags: [],
        },
      ],
    });
    const candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<Record<string, unknown>>;
    candidates[0].status = 'queued';
    await writeJson(join(temp, 'imports', 'candidates.json'), candidates);
    const invalidReport = await validate();
    expect(
      invalidReport.errors.some((error) =>
        error.includes('candidate cand_alpha is not confirmed/deep'),
      ),
    ).toBe(true);
  });
});

describe('Phase 1 monitor recipe pins', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-phase1-monitor-'));
    setDataDir(temp);
    await writeJson(join(temp, 'sources.json'), []);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    setDataDir(original);
    return rm(temp, { recursive: true, force: true });
  });

  it('detects github-tree commit drift and github-release tag drift without auto-following', async () => {
    const discovery = discoveryFile([
      treeRecipe({ repoPath: 'fonts' }),
      {
        id: 'acme-release',
        name: 'Acme release',
        adapter: 'github-release',
        repositoryUrl: 'https://github.com/acme/fonts',
        pinnedTag: 'v1.2.3',
        licenseFiles: ['LICENSE.txt'],
        tags: [],
      },
    ]);
    await writeJson(join(temp, 'discovery.json'), discovery);
    const before = await readFile(join(temp, 'discovery.json'), 'utf8');
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = urlOf(input);
      if (url.includes('/commits?')) {
        return jsonResponse([{ sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }]);
      }
      if (url.endsWith('/releases/latest')) {
        return jsonResponse({ tag_name: 'v9.9.9' });
      }
      throw new Error(`unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await monitor();
    const pending = JSON.parse(
      await readFile(join(temp, 'changes', 'pending.json'), 'utf8'),
    ) as Array<Record<string, unknown>>;
    expect(pending).toHaveLength(2);
    expect(pending.find((item) => item.sourceId === 'custom-tree')).toMatchObject({
      pinned: COMMIT,
      latest: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    });
    expect(pending.find((item) => item.sourceId === 'acme-release')).toMatchObject({
      pinned: 'v1.2.3',
      latest: 'v9.9.9',
    });
    expect(
      fetchMock.mock.calls.some(([arg]) =>
        urlOf(arg as string).includes(
          'https://api.github.com/repos/acme/fonts/commits?path=fonts&per_page=1',
        ),
      ),
    ).toBe(true);
    expect(await readFile(join(temp, 'discovery.json'), 'utf8')).toBe(before);
  });
});

describe('Phase 1 normalize source types and non-OFL semantics', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-phase1-normalize-'));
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
        id: 'site-source',
        name: 'Site Source',
        type: 'official_site',
        licenseUrl: 'https://example.com/site/license.txt',
      },
    ]);
    await writeJson(
      join(temp, 'discovery.json'),
      discoveryFile([
        manifestRecipe({
          id: 'package-manifest',
          sourceType: 'package',
          entries: [
            {
              name: 'Apache Package',
              licenseUrl: 'https://example.com/apache/license.txt',
              expectedLicense: 'Apache-2.0',
              files: [],
            },
          ],
        }),
        {
          id: 'release-recipe',
          name: 'Release recipe',
          adapter: 'github-release',
          repositoryUrl: 'https://github.com/acme/serif',
          pinnedTag: 'v1.0.0',
          familyName: 'Release Serif',
          licenseFiles: ['OFL.txt'],
          expectedLicense: 'OFL-1.1',
          tags: ['release'],
        },
      ]),
    );
    const evidenceBase = {
      sourceType: 'license_file',
      contentHash: sha256('license text'),
      retrievedAt: '2026-12-01T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    };
    const evidence = [
      {
        id: 'ev_pkg',
        sourceId: 'package-manifest',
        sourceUrl: 'https://example.com/apache/license.txt',
        ...evidenceBase,
      },
      {
        id: 'ev_rel',
        sourceId: 'release-recipe',
        sourceUrl:
          'https://github.com/acme/serif/releases/download/v1.0.0/OFL.txt',
        ...evidenceBase,
        contentHash: sha256('ofl release text'),
      },
      {
        id: 'ev_site',
        sourceId: 'site-source',
        sourceUrl: 'https://example.com/site/license.txt',
        ...evidenceBase,
        contentHash: sha256('ofl site text'),
      },
      {
        id: 'ev_icon',
        sourceId: 'icon-source',
        sourceUrl: 'https://example.com/icon/license.txt',
        ...evidenceBase,
        contentHash: sha256('ofl icon text'),
      },
    ];
    for (const item of evidence) {
      await writeJson(join(temp, 'evidence', `${item.id}.json`), item);
    }
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_pkg',
        sourceId: 'package-manifest',
        name: 'Apache Package',
        licenseUrl: 'https://example.com/apache/license.txt',
        version: null,
        repositoryCommit: null,
        expectedLicense: 'Apache-2.0',
        tags: ['package'],
        aliases: ['Pkg Alias'],
        status: 'confirmed',
        evidenceIds: ['ev_pkg'],
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'cand_rel',
        sourceId: 'release-recipe',
        name: 'Release Serif',
        licenseUrl:
          'https://github.com/acme/serif/releases/download/v1.0.0/OFL.txt',
        version: null,
        repositoryCommit: null,
        expectedLicense: 'OFL-1.1',
        tags: ['release'],
        status: 'confirmed',
        evidenceIds: ['ev_rel'],
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'cand_site',
        sourceId: 'site-source',
        name: 'Site Sans',
        licenseUrl: 'https://example.com/site/license.txt',
        version: null,
        repositoryCommit: null,
        expectedLicense: 'OFL-1.1',
        tags: [],
        status: 'confirmed',
        evidenceIds: ['ev_site'],
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'cand_icon',
        sourceId: 'icon-source',
        name: 'Icon Hearts',
        licenseUrl: 'https://example.com/icon/license.txt',
        version: null,
        repositoryCommit: null,
        expectedLicense: 'OFL-1.1',
        tags: ['icon-font'],
        status: 'confirmed',
        evidenceIds: ['ev_icon'],
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
  });

  afterEach(async () => {
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  it('propagates sourceType from source/recipe records and keeps non-OFL unreviewed unknown', async () => {
    await normalize();
    const families = await readdir(join(temp, 'families'));
    const familyRecords = await Promise.all(
      families.map(async (file) => JSON.parse(await readFile(join(temp, 'families', file), 'utf8'))),
    );
    const apacheFamily = familyRecords.find((item) => item.name === 'Apache Package');
    expect(apacheFamily.aliases).toEqual(['Pkg Alias']);

    const versionFiles = await readdir(join(temp, 'versions'));
    const versions = await Promise.all(
      versionFiles.map(async (file) => JSON.parse(await readFile(join(temp, 'versions', file), 'utf8'))),
    );
    const versionByFamily = new Map(versions.map((item) => [item.fontFamilyId, item]));
    expect(versionByFamily.get(apacheFamily.id)?.sourceType).toBe('package');
    expect(versionByFamily.get(apacheFamily.id)?.verificationStatus).toBe('needs_review');
    const releaseFamily = familyRecords.find((item) => item.name === 'Release Serif');
    expect(versionByFamily.get(releaseFamily.id)?.sourceType).toBe('github_release');
    const siteFamily = familyRecords.find((item) => item.name === 'Site Sans');
    expect(versionByFamily.get(siteFamily.id)?.sourceType).toBe('official_site');

    const ruleFiles = await readdir(join(temp, 'usage-rules'));
    const rules = await Promise.all(
      ruleFiles.map(async (file) => JSON.parse(await readFile(join(temp, 'usage-rules', file), 'utf8'))),
    );
    const apacheRules = rules.filter(
      (rule) => rule.fontVersionId === versionByFamily.get(apacheFamily.id)?.id,
    );
    expect(apacheRules).toHaveLength(11);
    expect(apacheRules.every((rule) => rule.status === 'unknown')).toBe(true);
    expect(apacheRules.every((rule) => rule.ruleVersion === 'unknown-v1')).toBe(true);
    const iconFamily = familyRecords.find((item) => item.name === 'Icon Hearts');
    const iconRules = rules.filter(
      (rule) => rule.fontVersionId === versionByFamily.get(iconFamily.id)?.id,
    );
    expect(iconRules).toHaveLength(11);
    expect(iconRules.every((rule) => rule.status === 'unknown')).toBe(true);
    expect(iconRules.every((rule) => rule.ruleVersion === 'unknown-v1')).toBe(true);
    const releaseRules = rules.filter(
      (rule) => rule.fontVersionId === versionByFamily.get(releaseFamily.id)?.id,
    );
    expect(releaseRules).toHaveLength(11);
    expect(releaseRules.every((rule) => rule.ruleVersion === 'ofl-v1')).toBe(true);
    expect(
      releaseRules.reduce<Record<string, number>>((counts, rule) => {
        counts[String(rule.status)] = (counts[String(rule.status)] ?? 0) + 1;
        return counts;
      }, {}),
    ).toEqual({ allowed: 9, conditional: 1, restricted: 1 });

    const licenseFiles = await readdir(join(temp, 'licenses'));
    const licenses = await Promise.all(
      licenseFiles.map(async (file) => JSON.parse(await readFile(join(temp, 'licenses', file), 'utf8'))),
    );
    expect(licenses.find((item) => item.canonicalName === 'Apache-2.0')).toMatchObject({
      spdxId: 'Apache-2.0',
      redistributionPolicy: 'unknown',
    });
  });
});

describe('Phase 1 import-files adapters', () => {
  let temp: string;
  let original: string;
  let versionId: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-phase1-import-'));
    setDataDir(temp);
    const familyId = stableId('fam', ['manifest alpha']);
    versionId = stableId('ver', [familyId, `commit:${COMMIT}`]);
    await writeJson(join(temp, 'versions', `${versionId}.json`), {
      id: versionId,
      fontFamilyId: familyId,
      version: null,
      repositoryCommit: COMMIT,
      sourceType: 'package',
      verificationStatus: 'needs_review',
      evidenceIds: [],
      createdAt: '2026-12-01T00:00:00.000Z',
    });
    await writeJson(join(temp, 'sources.json'), []);
    await writeJson(
      join(temp, 'discovery.json'),
      discoveryFile([
        manifestRecipe({ fileRules: { include: ['\\.ttf$'], exclude: ['[Ii]talic'] } }),
      ]),
    );
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_alpha',
        sourceId: 'reviewed-manifest',
        name: 'Manifest Alpha',
        licenseUrl: 'https://example.com/licenses/alpha.txt',
        repositoryCommit: COMMIT,
        version: null,
        expectedLicense: 'OFL-1.1',
        tags: ['reviewed'],
        status: 'confirmed',
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    setDataDir(original);
    return rm(temp, { recursive: true, force: true });
  });

  it('imports manifest direct files, verifies SHA256SUMS, stores metadata only, and skips on rerun', async () => {
    const fontUrl = 'https://example.com/fonts/A-Regular.ttf';
    const checksumUrl = 'https://example.com/fonts/SHA256SUMS.txt';
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = urlOf(input);
      if (url === checksumUrl) {
        return new Response(`${sha256(FONT_BYTES)}  A-Regular.ttf\n`, { status: 200 });
      }
      if (url === fontUrl) return new Response(FONT_BYTES, { status: 200 });
      throw new Error(`unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await importFiles({ concurrency: 2 });
    const filesDir = join(temp, 'files');
    const stored = await readdir(filesDir);
    expect(stored).toEqual([
      `${stableId('file', [versionId, 'A-Regular.ttf'])}.json`,
    ]);
    const record = JSON.parse(
      await readFile(join(filesDir, stored[0]), 'utf8'),
    ) as Record<string, unknown>;
    expect(record).toMatchObject({
      id: stableId('file', [versionId, 'A-Regular.ttf']),
      fontVersionId: versionId,
      filename: 'A-Regular.ttf',
      format: 'ttf',
      sourceUrl: fontUrl,
      sha256: sha256(FONT_BYTES),
      fileSize: FONT_BYTES.length,
    });
    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'file-import-report.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(report).toMatchObject({
      versionsProcessed: 1,
      skipped: 0,
      recordsWritten: 1,
      recordsTotal: 1,
      failures: [],
      skips: [],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const secondFetch = vi.fn();
    vi.stubGlobal('fetch', secondFetch);
    await importFiles();
    expect(secondFetch).not.toHaveBeenCalled();
    const rerunReport = JSON.parse(
      await readFile(join(temp, 'imports', 'file-import-report.json'), 'utf8'),
    ) as { skipped: number; recordsWritten: number; skips: Array<Record<string, unknown>> };
    expect(rerunReport.skipped).toBe(1);
    expect(rerunReport.recordsWritten).toBe(0);
    expect(rerunReport.skips).toEqual([
      { versionId, family: 'Manifest Alpha', reason: 'existing file records' },
    ]);
  });

  it('rejects checksum mismatch, records failure, and preserves existing records', async () => {
    const candidatePath = join(temp, 'imports', 'candidates.json');
    const candidates = JSON.parse(await readFile(candidatePath, 'utf8')) as Array<
      Record<string, unknown>
    >;
    candidates[0].files = [
      {
        url: 'https://example.com/fonts/A-Regular.ttf',
        filename: 'A-Regular.ttf',
        path: 'A-Regular.ttf',
      },
    ];
    candidates[0].checksumUrls = ['https://example.com/fonts/SHA256SUMS.txt'];
    await writeJson(candidatePath, candidates);
    const existingId = stableId('file', [versionId, 'Existing.ttf']);
    await writeJson(join(temp, 'files', `${existingId}.json`), {
      id: existingId,
      fontVersionId: versionId,
      filename: 'Existing.ttf',
      format: 'ttf',
      sourceUrl: 'https://example.com/fonts/Existing.ttf',
      sha256: sha256('existing'),
      fileSize: 8,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = urlOf(input);
        if (url.endsWith('SHA256SUMS.txt')) {
          return new Response(`${'0'.repeat(64)}  A-Regular.ttf\n`, { status: 200 });
        }
        return new Response(FONT_BYTES, { status: 200 });
      }),
    );

    await importFiles({ force: true });
    const filesDir = await readdir(join(temp, 'files'));
    expect(filesDir).toEqual([`${existingId}.json`]);
    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'file-import-report.json'), 'utf8'),
    ) as { recordsWritten: number; failures: Array<{ reason: string }> };
    expect(report.recordsWritten).toBe(0);
    expect(report.failures[0].reason).toContain('sha256 checksum mismatch');
  });

  it('enforces file limits, rejects unsafe URLs, and validates concurrency', async () => {
    const candidatePath = join(temp, 'imports', 'candidates.json');
    const candidates = JSON.parse(await readFile(candidatePath, 'utf8')) as Array<
      Record<string, unknown>
    >;
    candidates[0].files = Array.from({ length: 7 }, (_, index) => ({
      url: `https://example.com/fonts/Font-${index}.ttf`,
      filename: `Font-${index}.ttf`,
      path: `Font-${index}.ttf`,
    }));
    await writeJson(candidatePath, candidates);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(FONT_BYTES, { status: 200 })));

    await importFiles({ concurrency: 4 });
    const stored = await readdir(join(temp, 'files'));
    expect(stored).toHaveLength(6);
    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'file-import-report.json'), 'utf8'),
    ) as { recordsWritten: number; failures: unknown[]; skips: unknown[] };
    expect(report.recordsWritten).toBe(6);
    expect(report.failures).toEqual([]);
    expect(report.skips).toEqual([]);

    await expect(importFiles({ concurrency: 0 })).rejects.toThrow(/concurrency must be an integer/);
    await expect(importFiles({ concurrency: 33 })).rejects.toThrow(/concurrency must be an integer/);

    // 删除已有文件记录，测试不安全 URL 被拒绝且不下载。
    await rm(join(temp, 'files'), { recursive: true, force: true });
    candidates[0].files = [
      {
        url: 'http://example.com/fonts/Unsafe.ttf',
        filename: 'Unsafe.ttf',
        path: 'Unsafe.ttf',
      },
    ];
    await writeJson(candidatePath, candidates);
    const unsafeFetch = vi.fn();
    vi.stubGlobal('fetch', unsafeFetch);
    await importFiles({ force: true });
    expect(unsafeFetch).not.toHaveBeenCalled();
    const unsafeReport = JSON.parse(
      await readFile(join(temp, 'imports', 'file-import-report.json'), 'utf8'),
    ) as { recordsWritten: number; failures: Array<{ reason: string }> };
    expect(unsafeReport.recordsWritten).toBe(0);
    expect(unsafeReport.failures[0].reason).toContain('unsafe font file URL');
  });

  it('discovers and verifies checksum files from github-tree recipe and retries transient failures', async () => {
    await writeJson(
      join(temp, 'discovery.json'),
      discoveryFile([
        {
          id: 'tree-checksum',
          name: 'Tree checksum',
          adapter: 'github-tree',
          repositoryUrl: 'https://github.com/acme/treefonts',
          pinnedCommit: COMMIT,
          licenseFiles: ['OFL.txt'],
          checksumFiles: ['SHA256SUMS.txt'],
          expectedLicense: 'OFL-1.1',
          tags: ['tree'],
        },
      ]),
    );
    const familyId = stableId('fam', ['tree checksum']);
    const treeVersionId = stableId('ver', [familyId, `commit:${COMMIT}`]);
    await writeJson(join(temp, 'versions', `${treeVersionId}.json`), {
      id: treeVersionId,
      fontFamilyId: familyId,
      version: null,
      repositoryCommit: COMMIT,
      sourceType: 'official_repository',
      verificationStatus: 'needs_review',
      evidenceIds: [],
      createdAt: '2026-12-01T00:00:00.000Z',
    });
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_tree_checksum',
        sourceId: 'tree-checksum',
        name: 'Tree Checksum',
        licenseUrl: `https://raw.githubusercontent.com/acme/treefonts/${COMMIT}/ofl/tree/OFL.txt`,
        repositoryCommit: COMMIT,
        version: null,
        expectedLicense: 'OFL-1.1',
        tags: ['tree'],
        status: 'confirmed',
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
    let fontAttempts = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = urlOf(input);
      if (url.includes('/contents/ofl/tree?ref=')) {
        return jsonResponse([
          {
            path: 'ofl/tree/TreeChecksum-Regular.ttf',
            type: 'file',
            size: FONT_BYTES.length,
          },
          { path: 'ofl/tree/SHA256SUMS.txt', type: 'file', size: 80 },
        ]);
      }
      if (url.endsWith('/SHA256SUMS.txt')) {
        return new Response(
          `${sha256(FONT_BYTES)}  TreeChecksum-Regular.ttf\n`,
          { status: 200 },
        );
      }
      if (url.endsWith('/TreeChecksum-Regular.ttf')) {
        fontAttempts += 1;
        if (fontAttempts === 1) return new Response('temporary', { status: 500 });
        return new Response(FONT_BYTES, { status: 200 });
      }
      throw new Error(`unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    await importFiles();
    expect(fontAttempts).toBe(2);
    const stored = await readdir(join(temp, 'files'));
    expect(stored).toEqual([
      `${stableId('file', [treeVersionId, 'ofl/tree/TreeChecksum-Regular.ttf'])}.json`,
    ]);
    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'file-import-report.json'), 'utf8'),
    ) as { failures: unknown[]; recordsWritten: number };
    expect(report.failures).toEqual([]);
    expect(report.recordsWritten).toBe(1);
  });
});
