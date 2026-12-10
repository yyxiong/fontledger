import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discover, fetch, normalize } from './commands.js';
import { getDataDir, setDataDir, writeJson } from './util.js';

const COMMIT = '9710da1eacb3be272583c3224dcb70f9da6eadbb';
const ETAG = '"tree-etag-1"';

const TREE = {
  sha: COMMIT,
  truncated: false,
  tree: [
    { path: 'ofl/inter/OFL.txt', type: 'blob' },
    { path: 'ofl/freshfont/OFL.txt', type: 'blob' },
    { path: 'ofl/freshfont/METADATA.pb', type: 'blob' },
    { path: 'apache/apacheold/OFL.txt', type: 'blob' },
    { path: 'ofl/another/OFL.txt', type: 'blob' },
    { path: 'ofl/another/METADATA.pb', type: 'blob' },
  ],
};

interface CandidateFile {
  id: string;
  sourceId: string;
  name: string;
  licenseUrl: string;
  repositoryCommit: string | null;
  expectedLicense?: string;
  tags: string[];
  status?: string;
  evidenceIds?: string[];
  licenseHistory?: string[];
  discoveredAt: string;
}

describe('discover command (mocked network)', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-disc-'));
    setDataDir(temp);
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'gf-inter',
        name: 'Inter',
        type: 'official_repository',
        repositoryUrl: 'https://github.com/google/fonts',
        repoPath: 'ofl/inter',
        pinnedCommit: COMMIT,
        licenseUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/inter/OFL.txt`,
        expectedLicense: 'OFL-1.1',
        tags: [],
      },
    ]);
    await writeJson(join(temp, 'manifest.json'), {
      schemaVersion: '1',
      pipelineVersion: '0.1.0',
      lastCleanedAt: null,
      sourcesPinned: 1,
      records: {},
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  async function loadCandidates(): Promise<CandidateFile[]> {
    return JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as CandidateFile[];
  }

  it('discovers new ofl families as queued candidates without duplicating curated sources', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify(TREE), { status: 200, headers: { etag: ETAG } }),
    ));
    await discover();

    const candidates = await loadCandidates();
    const seed = candidates.find((item) => item.sourceId === 'gf-inter');
    expect(seed).toBeDefined();
    expect(seed?.status ?? 'confirmed').toBe('confirmed');

    const fresh = candidates.filter((item) => item.sourceId !== 'gf-inter');
    expect(fresh.map((item) => item.name).sort()).toEqual(['another', 'freshfont']);
    for (const item of fresh) {
      expect(item.status).toBe('queued');
      expect(item.repositoryCommit).toBe(COMMIT);
      expect(item.expectedLicense).toBe('OFL-1.1');
      expect(item.licenseUrl).toBe(
        `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/${item.name}/OFL.txt`,
      );
    }
  });

  it('is idempotent: repeated runs keep candidate ids and discoveredAt stable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify(TREE), { status: 200, headers: { etag: ETAG } }),
    ));
    await discover();
    const first = await loadCandidates();

    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(null, { status: 304, headers: { etag: ETAG } }),
    ));
    await discover();
    const second = await loadCandidates();

    expect(second).toEqual(first);
    expect(second.length).toBe(first.length);
  });

  it('sends If-None-Match on the second run and reuses the cached tree on 304', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify(TREE), { status: 200, headers: { etag: ETAG } });
      }
      expect(init?.headers?.['if-none-match']).toBe(ETAG);
      return new Response(null, { status: 304, headers: { etag: ETAG } });
    }));
    await discover();
    const cacheAfterFirst = await readFile(join(temp, 'imports', 'discover-cache.json'), 'utf8');
    await discover();
    // 304 复用：paths 不变时 cache 不重写（scannedAt 稳定，避免 bot PR 噪音）
    expect(await readFile(join(temp, 'imports', 'discover-cache.json'), 'utf8')).toBe(cacheAfterFirst);
    expect(calls).toBe(2);
    const candidates = await loadCandidates();
    expect(candidates.filter((item) => item.name === 'freshfont')).toHaveLength(1);
  });

  it('keeps a human-reviewed status when the same candidate is rediscovered', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify(TREE), { status: 200, headers: { etag: ETAG } }),
    ));
    await discover();
    const candidates = await loadCandidates();
    const fresh = candidates.find((item) => item.name === 'freshfont');
    expect(fresh?.status).toBe('queued');
    // 人工确认为 confirmed 后重跑 discover，不应被降级回 queued。
    fresh!.status = 'confirmed';
    await writeJson(join(temp, 'imports', 'candidates.json'), candidates);
    await discover();
    const after = await loadCandidates();
    expect(after.find((item) => item.name === 'freshfont')?.status).toBe('confirmed');
  });

  it('carries evidenceIds across a re-pin by sourceId (L5 regression)', async () => {
    const oldCommit = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_previous_pin',
        sourceId: 'gf-inter',
        name: 'Inter',
        licenseUrl: `https://raw.githubusercontent.com/google/fonts/${oldCommit}/ofl/inter/OFL.txt`,
        repositoryCommit: oldCommit,
        version: null,
        expectedLicense: 'OFL-1.1',
        tags: [],
        status: 'confirmed',
        evidenceIds: ['ev_old_revision', 'ev_current_revision'],
        discoveredAt: '2026-12-03T00:00:00.000Z',
      },
    ]);
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify(TREE), { status: 200, headers: { etag: ETAG } }),
    ));
    await discover();

    const seed = (await loadCandidates()).find((item) => item.sourceId === 'gf-inter');
    // pin 前进后 candidate id 会变，但旧 revision 证据必须继续挂在该来源下。
    expect(seed?.id).not.toBe('cand_previous_pin');
    expect(seed?.evidenceIds).toEqual(['ev_current_revision', 'ev_old_revision']);
  });

  it('copies licenseHistory from the source onto the candidate', async () => {
    const historyUrl = `https://raw.githubusercontent.com/google/fonts/${'b'.repeat(40)}/ofl/inter/OFL.txt`;
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'gf-inter',
        name: 'Inter',
        type: 'official_repository',
        repositoryUrl: 'https://github.com/google/fonts',
        repoPath: 'ofl/inter',
        pinnedCommit: COMMIT,
        licenseUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/inter/OFL.txt`,
        licenseHistory: [historyUrl],
        expectedLicense: 'OFL-1.1',
        tags: [],
      },
    ]);
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify(TREE), { status: 200, headers: { etag: ETAG } }),
    ));
    await discover();

    const seed = (await loadCandidates()).find((item) => item.sourceId === 'gf-inter');
    expect(seed?.licenseHistory).toEqual([historyUrl]);
  });

  it('survives tree API failure and still writes seed candidates', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('rate limited', { status: 403 })));
    await discover();
    const candidates = await loadCandidates();
    expect(candidates.map((item) => item.sourceId)).toEqual(['gf-inter']);
  });
});

describe('queued candidates stay out of fetch/normalize (mocked network)', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-queue-'));
    setDataDir(temp);
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_confirmed',
        sourceId: 'src-confirmed',
        name: 'Confirmed Sans',
        licenseUrl: 'https://example.com/ofl/confirmed/OFL.txt',
        version: null,
        repositoryCommit: COMMIT,
        tags: [],
        status: 'confirmed',
        discoveredAt: '2026-12-03T00:00:00.000Z',
      },
      {
        id: 'cand_queued',
        sourceId: 'tree-scan',
        name: 'queuedfont',
        licenseUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/queuedfont/OFL.txt`,
        version: null,
        repositoryCommit: COMMIT,
        expectedLicense: 'OFL-1.1',
        tags: ['google-fonts', 'discovered'],
        status: 'queued',
        discoveredAt: '2026-12-03T00:00:00.000Z',
      },
    ]);
    await writeJson(join(temp, 'manifest.json'), {
      schemaVersion: '1',
      pipelineVersion: '0.1.0',
      lastCleanedAt: null,
      sourcesPinned: 1,
      records: {},
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  it('fetch only requests confirmed candidates', async () => {
    const fetchedUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      fetchedUrls.push(url);
      return new Response('OFL text', { status: 200 });
    }));
    await fetch();
    expect(fetchedUrls).toHaveLength(1);
    expect(fetchedUrls[0]).toContain('confirmed');
    const candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<{ id: string; evidenceIds?: string[] }>;
    expect(candidates.find((item) => item.id === 'cand_queued')?.evidenceIds).toBeUndefined();
  });

  it('normalize does not create records for queued candidates', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('OFL text', { status: 200 })));
    await fetch();
    await normalize();
    const families = JSON.parse(
      await readFile(join(temp, 'manifest.json'), 'utf8'),
    ) as { records: { families: number; versions: number } };
    expect(families.records.families).toBe(1);
    expect(families.records.versions).toBe(1);
  });

  it('fetches declared licenseHistory revisions and marks the candidate conflicting', async () => {
    const currentCommit = 'c'.repeat(40);
    const oldCommit = 'b'.repeat(40);
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_conflict',
        sourceId: 'gf-conflict',
        name: 'Conflict Sans',
        licenseUrl: `https://raw.githubusercontent.com/google/fonts/${currentCommit}/ofl/conflictsans/OFL.txt`,
        licenseHistory: [
          `https://raw.githubusercontent.com/google/fonts/${oldCommit}/ofl/conflictsans/OFL.txt`,
        ],
        version: null,
        repositoryCommit: currentCommit,
        expectedLicense: 'OFL-1.1',
        tags: [],
        status: 'confirmed',
        discoveredAt: '2026-12-03T00:00:00.000Z',
      },
    ]);
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      new Response(url.includes(oldCommit) ? 'OFL revision A' : 'OFL revision B', { status: 200 }),
    ));

    await fetch();
    const [candidate] = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<{ evidenceIds?: string[] }>;
    expect(candidate.evidenceIds).toHaveLength(2);

    await normalize();
    const versionFiles = (await readdir(join(temp, 'versions'))).filter((name) => name.endsWith('.json'));
    const versions = await Promise.all(versionFiles.map(async (name) =>
      JSON.parse(await readFile(join(temp, 'versions', name), 'utf8')) as { verificationStatus: string },
    ));
    expect(versions).toHaveLength(1);
    expect(versions[0].verificationStatus).toBe('conflicting');
    const conflicts = JSON.parse(
      await readFile(join(temp, 'changes', 'conflicts.json'), 'utf8'),
    ) as Array<{ sourceId: string; hashes: string[] }>;
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].hashes).toHaveLength(2);
  });
});
