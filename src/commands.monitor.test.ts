import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { monitor } from './commands.js';
import { getDataDir, setDataDir, sha256, writeJson } from './util.js';

const COMMIT = '9710da1eacb3be272583c3224dcb70f9da6eadbb';

interface LicenseWatchRow {
  sourceId: string;
  url: string;
  knownHashes: string[];
  currentHash: string | null;
  changed: boolean;
  linkStatus: 'ok' | 'unavailable';
  detail?: string;
  checkedAt: string;
}

interface ReleaseRow {
  sourceId: string;
  repo: string;
  lastSeenTag: string | null;
  latestTag: string | null;
  newRelease: boolean;
  checkedAt: string;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// 按 URL 路由的 mock：commits API / releases API / license 文本各自可控。
function routeFetch(routes: Array<{ match: (url: string) => boolean; respond: () => Response }>): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const route = routes.find((r) => r.match(url));
    if (!route) throw new Error(`unexpected fetch: ${url}`);
    return route.respond();
  }));
}

describe('monitor license watch (D1/D3)', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-watch-'));
    setDataDir(temp);
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'gf-test',
        name: 'Test Sans',
        type: 'official_repository',
        repositoryUrl: 'https://github.com/google/fonts',
        repoPath: 'ofl/testsans',
        pinnedCommit: COMMIT,
        licenseUrl: 'https://example.com/ofl/testsans/OFL.txt',
        tags: [],
      },
    ]);
    await writeJson(join(temp, 'evidence', `ev_${sha256('old license').slice(0, 24)}.json`), {
      id: `ev_${sha256('old license').slice(0, 24)}`,
      sourceId: 'gf-test',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/ofl/testsans/OFL.txt',
      contentHash: sha256('old license'),
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  async function readWatch(): Promise<LicenseWatchRow[]> {
    return JSON.parse(
      await readFile(join(temp, 'changes', 'license-hashes.json'), 'utf8'),
    ) as LicenseWatchRow[];
  }

  it('detects license hash drift against known evidence', async () => {
    routeFetch([
      { match: (u) => u.includes('/commits?path='), respond: () => jsonResponse([{ sha: COMMIT }]) },
      { match: (u) => u.includes('example.com/ofl/testsans/OFL.txt'), respond: () => new Response('new license text', { status: 200 }) },
    ]);
    await monitor();
    const rows = await readWatch();
    expect(rows).toHaveLength(1);
    expect(rows[0].changed).toBe(true);
    expect(rows[0].linkStatus).toBe('ok');
    expect(rows[0].knownHashes).toEqual([sha256('old license')]);
    expect(rows[0].currentHash).toBe(sha256('new license text'));
  });

  it('reports no change when the hash still matches', async () => {
    routeFetch([
      { match: (u) => u.includes('/commits?path='), respond: () => jsonResponse([{ sha: COMMIT }]) },
      { match: (u) => u.includes('example.com/ofl/testsans/OFL.txt'), respond: () => new Response('old license', { status: 200 }) },
    ]);
    await monitor();
    const rows = await readWatch();
    expect(rows[0].changed).toBe(false);
    expect(rows[0].linkStatus).toBe('ok');
  });

  it('marks unavailable links and keeps evidence history intact', async () => {
    routeFetch([
      { match: (u) => u.includes('/commits?path='), respond: () => jsonResponse([{ sha: COMMIT }]) },
      { match: (u) => u.includes('example.com/ofl/testsans/OFL.txt'), respond: () => new Response('gone', { status: 404 }) },
    ]);
    await monitor();
    const rows = await readWatch();
    expect(rows[0].linkStatus).toBe('unavailable');
    expect(rows[0].changed).toBe(false);
    expect(rows[0].currentHash).toBeNull();
    // 历史保留：evidence 未被删除
    const evidence = JSON.parse(
      await readFile(join(temp, 'evidence', `ev_${sha256('old license').slice(0, 24)}.json`), 'utf8'),
    ) as Record<string, unknown>;
    expect(evidence.contentHash).toBe(sha256('old license'));
  });
});

describe('monitor release watch (D2)', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-rel-'));
    setDataDir(temp);
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'adobe-test',
        name: 'Test Sans',
        foundry: 'Adobe',
        type: 'official_repository',
        repositoryUrl: 'https://github.com/adobe-fonts/test',
        repoPath: 'LICENSE.txt',
        pinnedCommit: COMMIT,
        licenseUrl: 'https://example.com/LICENSE.txt',
        expectedLicense: 'OFL-1.1',
        tags: [],
      },
    ]);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  async function readReleases(): Promise<ReleaseRow[]> {
    return JSON.parse(
      await readFile(join(temp, 'changes', 'releases.json'), 'utf8'),
    ) as ReleaseRow[];
  }

  it('seeds lastSeenTag on first run without reporting a new release', async () => {
    routeFetch([
      { match: (u) => u.includes('/commits?path='), respond: () => jsonResponse([{ sha: COMMIT }]) },
      { match: (u) => u.includes('example.com/LICENSE.txt'), respond: () => new Response('old license', { status: 200 }) },
      { match: (u) => u.includes('/releases/latest'), respond: () => jsonResponse({ tag_name: 'v2.001R' }) },
    ]);
    await monitor();
    const rows = await readReleases();
    expect(rows).toHaveLength(1);
    expect(rows[0].newRelease).toBe(false);
    expect(rows[0].lastSeenTag).toBe('v2.001R');
    expect(rows[0].latestTag).toBe('v2.001R');
  });

  it('reports a new release exactly once and updates lastSeenTag', async () => {
    routeFetch([
      { match: (u) => u.includes('/commits?path='), respond: () => jsonResponse([{ sha: COMMIT }]) },
      { match: (u) => u.includes('example.com/LICENSE.txt'), respond: () => new Response('old license', { status: 200 }) },
      { match: (u) => u.includes('/releases/latest'), respond: () => jsonResponse({ tag_name: 'v2.005R' }) },
    ]);
    // 预置上次记录的 tag（模拟上一轮运行）
    await writeJson(join(temp, 'changes', 'releases.json'), [
      {
        sourceId: 'adobe-test',
        repo: 'adobe-fonts/test',
        lastSeenTag: 'v2.001R',
        latestTag: 'v2.001R',
        newRelease: false,
        checkedAt: '2026-12-03T00:00:00.000Z',
      },
    ]);
    await monitor();
    let rows = await readReleases();
    expect(rows[0].newRelease).toBe(true);
    expect(rows[0].lastSeenTag).toBe('v2.005R');
    // 重复运行：tag 已记录，不再报告
    await monitor();
    rows = await readReleases();
    expect(rows[0].newRelease).toBe(false);
  });

  it('treats repos without releases as no-op', async () => {
    routeFetch([
      { match: (u) => u.includes('/commits?path='), respond: () => jsonResponse([{ sha: COMMIT }]) },
      { match: (u) => u.includes('example.com/LICENSE.txt'), respond: () => new Response('old license', { status: 200 }) },
      { match: (u) => u.includes('/releases/latest'), respond: () => new Response('not found', { status: 404 }) },
    ]);
    await monitor();
    const rows = await readReleases();
    expect(rows[0].lastSeenTag).toBeNull();
    expect(rows[0].newRelease).toBe(false);
  });
});
