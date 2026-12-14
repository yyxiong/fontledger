import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildFreshness, monitor } from './commands.js';
import type { Evidence, Family, Version } from './types.js';
import { getDataDir, setDataDir, sha256, writeJson } from './util.js';

const COMMIT = '9710da1eacb3be272583c3224dcb70f9da6eadbb';

interface LicenseWatchRow {
  sourceId: string;
  url: string;
  knownHashes: string[];
  currentHash: string | null;
  normalizedHash: string | null;
  changed: boolean;
  linkStatus: 'ok' | 'unavailable';
  consecutiveFailures: number;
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

  it('archives one monitor snapshot per day under history/monitor', async () => {
    routeFetch([
      { match: (u) => u.includes('/commits?path='), respond: () => jsonResponse([{ sha: COMMIT }]) },
      { match: (u) => u.includes('example.com/ofl/testsans/OFL.txt'), respond: () => new Response('new license text', { status: 200 }) },
    ]);
    await monitor();
    const historyDir = join(temp, 'history', 'monitor');
    const files = await readdir(historyDir);
    expect(files).toHaveLength(1);
    const raw = await readFile(join(historyDir, files[0]), 'utf8');
    const snapshot = JSON.parse(raw) as {
      date: string;
      sourcesChecked: number;
      licenseChanges: number;
      pendingSources: number;
    };
    expect(files[0]).toBe(`${snapshot.date}.json`);
    expect(snapshot.sourcesChecked).toBe(1);
    expect(snapshot.licenseChanges).toBe(1);
    expect(snapshot.pendingSources).toBe(0);
    await monitor();
    expect(await readdir(historyDir)).toEqual([files[0]]);
    expect(await readFile(join(historyDir, files[0]), 'utf8')).toBe(raw);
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

  it('marks 404 links unavailable immediately and tracks consecutive failures', async () => {
    routeFetch([
      { match: (u) => u.includes('/commits?path='), respond: () => jsonResponse([{ sha: COMMIT }]) },
      { match: (u) => u.includes('example.com/ofl/testsans/OFL.txt'), respond: () => new Response('gone', { status: 404 }) },
    ]);
    await monitor();
    const rows = await readWatch();
    expect(rows[0].linkStatus).toBe('unavailable');
    expect(rows[0].changed).toBe(false);
    expect(rows[0].currentHash).toBeNull();
    expect(rows[0].consecutiveFailures).toBe(1);
    // 历史保留：evidence 未被删除
    const evidence = JSON.parse(
      await readFile(join(temp, 'evidence', `ev_${sha256('old license').slice(0, 24)}.json`), 'utf8'),
    ) as Record<string, unknown>;
    expect(evidence.contentHash).toBe(sha256('old license'));
  });

  it('aggregates knownHashes from candidates evidenceIds (fixes baseline loss)', async () => {
    // 添加一个 candidate，其 evidenceIds 指向一个不同 sourceId 的 evidence
    // 模拟 fetch 去重后 evidence 只归属首个抓取来源的情况
    const sharedEvidenceId = `ev_${sha256('shared license').slice(0, 24)}`;
    await writeJson(join(temp, 'evidence', `${sharedEvidenceId}.json`), {
      id: sharedEvidenceId,
      sourceId: 'gf-other', // 不同 sourceId
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/ofl/other/OFL.txt',
      contentHash: sha256('shared license'),
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand-test',
        sourceId: 'gf-test', // 与 source 匹配
        name: 'Test Sans',
        licenseUrl: 'https://example.com/ofl/testsans/OFL.txt',
        evidenceIds: [sharedEvidenceId], // 指向共享 evidence
        status: 'confirmed',
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
    routeFetch([
      { match: (u) => u.includes('/commits?path='), respond: () => jsonResponse([{ sha: COMMIT }]) },
      { match: (u) => u.includes('example.com/ofl/testsans/OFL.txt'), respond: () => new Response('shared license', { status: 200 }) },
    ]);
    await monitor();
    const rows = await readWatch();
    // knownHashes 应包含从 candidates 聚合的 hash
    expect(rows[0].knownHashes).toContain(sha256('shared license'));
    // 当前内容与已知 hash 匹配，不应报告变化
    expect(rows[0].changed).toBe(false);
  });

  it('tracks drift events from detection through resolution (D9)', async () => {
    routeFetch([
      { match: (u) => u.includes('/commits?path='), respond: () => jsonResponse([{ sha: COMMIT }]) },
      { match: (u) => u.includes('example.com/ofl/testsans/OFL.txt'), respond: () => new Response('new license text', { status: 200 }) },
    ]);
    await monitor();
    let events = JSON.parse(
      await readFile(join(temp, 'changes', 'drift-events.json'), 'utf8'),
    ) as Array<{ sourceId: string; kind: string; firstDetectedAt: string; resolvedAt: string | null }>;
    expect(events).toHaveLength(1);
    expect(events[0].kind).toBe('license_hash');
    expect(events[0].resolvedAt).toBeNull();
    const firstDetectedAt = events[0].firstDetectedAt;

    // 接下来抓取到与已知 hash 一致的内容：事件解决，首次检测时间保留。
    routeFetch([
      { match: (u) => u.includes('/commits?path='), respond: () => jsonResponse([{ sha: COMMIT }]) },
      { match: (u) => u.includes('example.com/ofl/testsans/OFL.txt'), respond: () => new Response('old license', { status: 200 }) },
    ]);
    await monitor();
    events = JSON.parse(
      await readFile(join(temp, 'changes', 'drift-events.json'), 'utf8'),
    ) as typeof events;
    expect(events).toHaveLength(1);
    expect(events[0].resolvedAt).not.toBeNull();
    expect(events[0].firstDetectedAt).toBe(firstDetectedAt);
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

describe('release freshness (DIF-07)', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-fresh-'));
    setDataDir(temp);
  });

  afterEach(async () => {
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  it('maps monitor drift to family freshness without changing conclusions', async () => {
    await writeJson(join(temp, 'changes', 'pending.json'), [
      { sourceId: 'gf-test', pinned: COMMIT, latest: 'f'.repeat(40), needsPin: false, detectedAt: '2026-12-02T00:00:00.000Z', url: '' },
    ]);
    await writeJson(join(temp, 'changes', 'license-hashes.json'), [
      { sourceId: 'gf-test', url: '', knownHashes: [], currentHash: null, normalizedHash: null, changed: true, linkStatus: 'ok', consecutiveFailures: 0, checkedAt: '2026-12-03T00:00:00.000Z' },
    ]);
    await writeJson(join(temp, 'changes', 'releases.json'), [
      { sourceId: 'gf-test', repo: 'google/fonts', lastSeenTag: 'v1', latestTag: 'v1', newRelease: false, checkedAt: '2026-12-03T00:00:00.000Z' },
    ]);
    await writeJson(join(temp, 'changes', 'drift-events.json'), [
      { sourceId: 'gf-test', kind: 'license_hash', firstDetectedAt: '2026-12-02T00:00:00.000Z', lastSeenAt: '2026-12-03T00:00:00.000Z', resolvedAt: null },
    ]);
    const families = [{ id: 'fam_test', name: 'Test Sans' }] as unknown as Family[];
    const versions = [{ id: 'ver_test', fontFamilyId: 'fam_test', evidenceIds: ['ev_test'] }] as unknown as Version[];
    const evidence = [
      { id: 'ev_test', sourceId: 'gf-test', retrievedAt: '2026-12-01T00:00:00.000Z', verifiedAt: null },
    ] as unknown as Evidence[];

    const freshness = await buildFreshness(families, versions, evidence, '2026-12-11T00:00:00.000Z');
    expect(freshness.generatedAt).toBe('2026-12-11T00:00:00.000Z');
    expect(freshness.monitor.pendingSources).toBe(1);
    expect(freshness.families.fam_test).toEqual({
      lastVerifiedAt: '2026-12-01T00:00:00.000Z',
      checkedAt: '2026-12-03T00:00:00.000Z',
      upstreamPending: true,
      pendingSince: '2026-12-02T00:00:00.000Z',
      reasons: ['commit', 'license_hash'],
    });

    // 事件解决且上游无漂移后，家庭不再标记待复核；最后核验时间仍来自 evidence。
    await writeJson(join(temp, 'changes', 'pending.json'), []);
    await writeJson(join(temp, 'changes', 'license-hashes.json'), [
      { sourceId: 'gf-test', url: '', knownHashes: [], currentHash: null, normalizedHash: null, changed: false, linkStatus: 'ok', consecutiveFailures: 0, checkedAt: '2026-12-04T00:00:00.000Z' },
    ]);
    await writeJson(join(temp, 'changes', 'drift-events.json'), [
      { sourceId: 'gf-test', kind: 'license_hash', firstDetectedAt: '2026-12-02T00:00:00.000Z', lastSeenAt: '2026-12-03T00:00:00.000Z', resolvedAt: '2026-12-04T00:00:00.000Z' },
    ]);
    const clear = await buildFreshness(families, versions, evidence, '2026-12-11T00:00:00.000Z');
    expect(clear.families.fam_test.upstreamPending).toBe(false);
    expect(clear.families.fam_test.pendingSince).toBeUndefined();
    expect(clear.families.fam_test.lastVerifiedAt).toBe('2026-12-01T00:00:00.000Z');
  });
});
