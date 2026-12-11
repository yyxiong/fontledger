import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetch, monitor } from './commands.js';
import { getDataDir, setDataDir, sha256, writeJson } from './util.js';

const COMMIT = '9710da1eacb3be272583c3224dcb70f9da6eadbb';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('fetch command (mocked network)', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-net-'));
    setDataDir(temp);
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_ok',
        sourceId: 'src-ok',
        name: 'Ok Sans',
        licenseUrl: 'https://example.com/ofl/oksans/OFL.txt',
        version: null,
        repositoryCommit: COMMIT,
        tags: [],
        discoveredAt: '2026-12-03T00:00:00.000Z',
      },
    ]);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  it('writes evidence and backfills candidate evidenceIds on success', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('OFL text', {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })));
    await fetch();
    const candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<{ evidenceIds: string[] }>;
    expect(candidates[0].evidenceIds).toHaveLength(1);
    const evidenceFile = join(temp, 'evidence', `${candidates[0].evidenceIds[0]}.json`);
    const evidence = JSON.parse(await readFile(evidenceFile, 'utf8')) as Record<string, unknown>;
    expect(evidence.sourceRevision).toBe(COMMIT);
    expect(evidence.licenseIds).toEqual([]);
    const errors = JSON.parse(await readFile(join(temp, 'imports', 'fetch-errors.json'), 'utf8'));
    expect(errors).toEqual([]);
  });

  it('reuses an existing append-only evidence record for identical content', async () => {
    // 预置同一内容的 evidence（旧 retrievedAt），fetch 不应覆盖内容字段
    const { sha256 } = await import('./util.js');
    const text = 'same OFL';
    const id = `ev_${sha256(text).slice(0, 24)}`;
    await writeJson(join(temp, 'evidence', `${id}.json`), {
      id,
      sourceId: 'src-old',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/old.txt',
      contentHash: sha256(text),
      retrievedAt: '2020-01-01T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'official_verified',
      textStorage: 'external_only',
      rights: 'third-party-original',
      fontVersionIds: [],
      fontFileIds: [],
      licenseIds: [],
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(text, { status: 200 })));
    await fetch();
    const evidence = JSON.parse(await readFile(join(temp, 'evidence', `${id}.json`), 'utf8')) as Record<string, unknown>;
    expect(evidence.retrievedAt).toBe('2020-01-01T00:00:00.000Z');
    expect(evidence.sourceId).toBe('src-old');
  });

  it('records fetch errors without throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 404 })));
    await fetch();
    const errors = JSON.parse(
      await readFile(join(temp, 'imports', 'fetch-errors.json'), 'utf8'),
    ) as Array<{ sourceId: string; error: string }>;
    expect(errors).toHaveLength(1);
    expect(errors[0].sourceId).toBe('src-ok');
    expect(errors[0].error).toContain('404');
  });

  it('skips URLs that are already backed by evidence', async () => {
    const hash = sha256('cached license');
    const id = `ev_${hash.slice(0, 24)}`;
    await writeJson(join(temp, 'evidence', `${id}.json`), {
      id,
      sourceId: 'src-ok',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/ofl/oksans/OFL.txt',
      contentHash: hash,
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_ok',
        sourceId: 'src-ok',
        name: 'Ok Sans',
        licenseUrl: 'https://example.com/ofl/oksans/OFL.txt',
        version: null,
        repositoryCommit: COMMIT,
        expectedLicense: 'OFL-1.1',
        tags: [],
        discoveredAt: '2026-12-03T00:00:00.000Z',
        status: 'confirmed',
        tier: 'catalog',
        evidenceIds: [id],
      },
    ]);
    const spy = vi.fn(async () => new Response('should not be fetched', { status: 500 }));
    vi.stubGlobal('fetch', spy);

    await fetch();
    expect(spy).not.toHaveBeenCalled();
    const candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<{ status: string }>;
    expect(candidates[0].status).toBe('confirmed');
  });

  it('demotes catalog candidates when no evidence can be fetched', async () => {
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_ok',
        sourceId: 'src-ok',
        name: 'Ok Sans',
        licenseUrl: 'https://example.com/ofl/oksans/OFL.txt',
        version: null,
        repositoryCommit: COMMIT,
        expectedLicense: 'OFL-1.1',
        tags: [],
        discoveredAt: '2026-12-03T00:00:00.000Z',
        tier: 'catalog',
      },
    ]);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 404 })));

    await fetch();
    const candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<{ status: string }>;
    expect(candidates[0].status).toBe('queued');
    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'fetch-report.json'), 'utf8'),
    ) as { demoted: Array<{ name: string }> };
    expect(report.demoted.map((item) => item.name)).toContain('Ok Sans');
  });
});

describe('monitor command (mocked network)', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-mon-'));
    setDataDir(temp);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  async function seedSource(pinned: string | null): Promise<void> {
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'gf-test',
        name: 'Test Sans',
        type: 'official_repository',
        repositoryUrl: 'https://github.com/google/fonts',
        repoPath: 'ofl/testsans',
        pinnedCommit: pinned,
        licenseUrl: 'https://example.com/OFL.txt',
        tags: [],
      },
    ]);
  }

  it('reports needsPin when source has no pinned commit', async () => {
    await seedSource(null);
    vi.stubGlobal('fetch', vi.fn(async () =>
      jsonResponse([{ sha: COMMIT }]),
    ));
    await monitor();
    const pending = JSON.parse(await readFile(join(temp, 'changes', 'pending.json'), 'utf8')) as Array<Record<string, unknown>>;
    expect(pending).toHaveLength(1);
    expect(pending[0].needsPin).toBe(true);
  });

  it('reports a change when upstream commit differs from pin', async () => {
    await seedSource(COMMIT);
    vi.stubGlobal('fetch', vi.fn(async () =>
      jsonResponse([{ sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }]),
    ));
    await monitor();
    const pending = JSON.parse(await readFile(join(temp, 'changes', 'pending.json'), 'utf8')) as Array<Record<string, unknown>>;
    expect(pending).toHaveLength(1);
    expect(pending[0].pinned).toBe(COMMIT);
    expect(pending[0].latest).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  });

  it('reports nothing when upstream matches the pin', async () => {
    await seedSource(COMMIT);
    vi.stubGlobal('fetch', vi.fn(async () =>
      jsonResponse([{ sha: COMMIT }]),
    ));
    await monitor();
    const pending = JSON.parse(await readFile(join(temp, 'changes', 'pending.json'), 'utf8'));
    expect(pending).toEqual([]);
  });

  it('survives API failures and leaves pending empty', async () => {
    await seedSource(COMMIT);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('rate limited', { status: 403 })));
    await monitor();
    const pending = JSON.parse(await readFile(join(temp, 'changes', 'pending.json'), 'utf8'));
    expect(pending).toEqual([]);
  });
});
