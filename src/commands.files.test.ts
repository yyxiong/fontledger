import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importFiles } from './commands.js';
import { getDataDir, setDataDir, sha256, stableId, writeJson } from './util.js';

const COMMIT = '9710da1eacb3be272583c3224dcb70f9da6eadbb';
const LICENSE_URL = `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/testsans/OFL.txt`;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('import-files command (mocked network)', () => {
  let temp: string;
  let original: string;
  let versionId: string;
  const fontBytes = Buffer.from('fake ttf payload');

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-files-'));
    setDataDir(temp);
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_test',
        sourceId: 'gf-test',
        name: 'Test Sans',
        licenseUrl: LICENSE_URL,
        version: null,
        repositoryCommit: COMMIT,
        expectedLicense: 'OFL-1.1',
        tags: [],
        discoveredAt: '2026-12-10T00:00:00.000Z',
      },
    ]);
    const familyId = stableId('fam', ['test sans']);
    versionId = stableId('ver', [familyId, `commit:${COMMIT}`]);
    await writeJson(join(temp, 'versions', `${versionId}.json`), {
      id: versionId,
      fontFamilyId: familyId,
      version: null,
      repositoryCommit: COMMIT,
      sourceType: 'official_repository',
      verificationStatus: 'needs_review',
      evidenceIds: [],
      createdAt: '2026-12-10T00:00:00.000Z',
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  function stubFetch(contents: unknown[], raw: () => Response): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/contents/')) return jsonResponse(contents);
        if (url.startsWith('https://raw.githubusercontent.com/')) return raw();
        throw new Error(`unexpected request ${url}`);
      }),
    );
  }

  it('lists the license directory, hashes binaries and writes FontFile records', async () => {
    stubFetch(
      [
        { path: 'ofl/testsans/TestSans-Regular.ttf', type: 'file', size: fontBytes.length },
        { path: 'ofl/testsans/TestSans-Italic.ttf', type: 'file', size: fontBytes.length },
        { path: 'ofl/testsans/OFL.txt', type: 'file', size: 12 },
      ],
      () => new Response(fontBytes, { status: 200 }),
    );

    await importFiles();

    const regular = JSON.parse(
      await readFile(
        join(temp, 'files', `${stableId('file', [versionId, 'ofl/testsans/TestSans-Regular.ttf'])}.json`),
        'utf8',
      ),
    ) as Record<string, unknown>;
    expect(regular).toMatchObject({
      fontVersionId: versionId,
      filename: 'TestSans-Regular.ttf',
      format: 'ttf',
      sha256: sha256(fontBytes),
      fileSize: fontBytes.length,
      sourceUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/testsans/TestSans-Regular.ttf`,
    });
    const italic = JSON.parse(
      await readFile(
        join(temp, 'files', `${stableId('file', [versionId, 'ofl/testsans/TestSans-Italic.ttf'])}.json`),
        'utf8',
      ),
    ) as Record<string, unknown>;
    expect(italic.filename).toBe('TestSans-Italic.ttf');

    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'file-import-report.json'), 'utf8'),
    ) as { versionsProcessed: number; recordsWritten: number; failures: unknown[] };
    expect(report.versionsProcessed).toBe(1);
    expect(report.recordsWritten).toBe(2);
    expect(report.failures).toEqual([]);
  });

  it('falls back to the repository tree when the license directory has no binaries', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/contents/')) return jsonResponse([]);
        if (url.includes('/git/trees/')) {
          return jsonResponse({
            tree: [{ path: 'fonts/ttf/TestSans-Regular.ttf', type: 'blob', size: fontBytes.length }],
          });
        }
        if (url.startsWith('https://raw.githubusercontent.com/')) {
          return new Response(fontBytes, { status: 200 });
        }
        throw new Error(`unexpected request ${url}`);
      }),
    );

    await importFiles();

    const file = JSON.parse(
      await readFile(
        join(temp, 'files', `${stableId('file', [versionId, 'fonts/ttf/TestSans-Regular.ttf'])}.json`),
        'utf8',
      ),
    ) as Record<string, unknown>;
    expect(file.filename).toBe('TestSans-Regular.ttf');
  });

  it('skips versions that already have file records unless forced', async () => {
    const existingId = stableId('file', [versionId, 'ofl/testsans/Old.ttf']);
    await writeJson(join(temp, 'files', `${existingId}.json`), {
      id: existingId,
      fontVersionId: versionId,
      filename: 'Old.ttf',
      format: 'ttf',
      sourceUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/testsans/Old.ttf`,
      sha256: sha256('old'),
      fileSize: 3,
    });
    const spy = vi.fn(async () => new Response('unexpected', { status: 500 }));
    vi.stubGlobal('fetch', spy);

    await importFiles();

    expect(spy).not.toHaveBeenCalled();
    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'file-import-report.json'), 'utf8'),
    ) as { skipped: number; recordsWritten: number; recordsTotal: number };
    expect(report.skipped).toBe(1);
    expect(report.recordsWritten).toBe(0);
    expect(report.recordsTotal).toBe(1);
  });

  it('falls back to root font directories when the recursive tree is truncated', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/contents/ofl/testsans')) return jsonResponse([]);
        if (url.includes('/git/trees/')) return jsonResponse({ truncated: true, tree: [] });
        if (/\/contents\?ref=/.test(url)) {
          return jsonResponse([
            { path: 'font', type: 'dir' },
            { path: 'README.md', type: 'file', size: 10 },
          ]);
        }
        if (url.includes('/contents/font?ref=')) {
          return jsonResponse([
            { path: 'font/TestSans-Regular.ttf', type: 'file', size: fontBytes.length },
          ]);
        }
        if (url.startsWith('https://raw.githubusercontent.com/')) {
          return new Response(fontBytes, { status: 200 });
        }
        throw new Error(`unexpected request ${url}`);
      }),
    );

    await importFiles();

    const file = JSON.parse(
      await readFile(
        join(temp, 'files', `${stableId('file', [versionId, 'font/TestSans-Regular.ttf'])}.json`),
        'utf8',
      ),
    ) as Record<string, unknown>;
    expect(file.filename).toBe('TestSans-Regular.ttf');
  });

  it('preserves existing files and reports failures when listing fails', async () => {
    const existingId = stableId('file', [versionId, 'ofl/testsans/Old.ttf']);
    await writeJson(join(temp, 'files', `${existingId}.json`), {
      id: existingId,
      fontVersionId: versionId,
      filename: 'Old.ttf',
      format: 'ttf',
      sourceUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/testsans/Old.ttf`,
      sha256: sha256('old'),
      fileSize: 3,
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 404 })));

    await importFiles({ force: true });

    const kept = JSON.parse(
      await readFile(join(temp, 'files', `${existingId}.json`), 'utf8'),
    ) as Record<string, unknown>;
    expect(kept.filename).toBe('Old.ttf');
    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'file-import-report.json'), 'utf8'),
    ) as { failures: Array<{ family: string; reason: string }> };
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0].family).toBe('Test Sans');
  });
});
