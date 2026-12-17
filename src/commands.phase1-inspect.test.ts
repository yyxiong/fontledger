import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createMock = vi.fn();

vi.mock('fontkit', () => ({
  create: (...args: unknown[]) => createMock(...args),
}));

import { inspectFiles } from './commands.js';
import { getDataDir, setDataDir, sha256, stableId, writeJson } from './util.js';

const COMMIT = '9710da1eacb3be272583c3224dcb70f9da6eadbb';
const FONT_BYTES = Buffer.from('resolved ttf payload');
const RESOLVED_URL = 'https://example.com/fonts/Resolved.ttf';
const OLD_URL = 'https://example.com/old/Resolved.ttf';

function fakeFont() {
  return {
    numGlyphs: 42,
    unitsPerEm: 1000,
    directory: { tables: { head: {}, hhea: {}, maxp: {}, 'OS/2': {} } },
    hhea: { ascent: 800, descent: -200, lineGap: 0 },
    'OS/2': { xHeight: 500, capHeight: 700 },
    _getTableStream: () => ({ pos: 0, readUInt16BE: () => 4 }),
  };
}

function urlOf(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
}

describe('Phase 1 inspect-files source resolution', () => {
  let temp: string;
  let original: string;
  let versionId: string;
  let fileId: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-phase1-inspect-'));
    setDataDir(temp);
    const familyId = stableId('fam', ['resolved sans']);
    versionId = stableId('ver', [familyId, `commit:${COMMIT}`]);
    fileId = stableId('file', [versionId, 'Resolved.ttf']);
    await writeJson(join(temp, 'sources.json'), []);
    await writeJson(join(temp, 'discovery.json'), {
      schemaVersion: 1,
      recipes: [
        {
          id: 'resolved-manifest',
          name: 'Resolved manifest',
          adapter: 'manifest',
          pinnedTag: 'manifest-2026-12',
          entries: [
            {
              name: 'Resolved Sans',
              licenseUrl: 'https://example.com/licenses/resolved.txt',
              files: [
                {
                  url: RESOLVED_URL,
                  filename: 'Resolved.ttf',
                  path: 'Resolved.ttf',
                },
              ],
            },
          ],
        },
      ],
    });
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_resolved',
        sourceId: 'resolved-manifest',
        name: 'Resolved Sans',
        licenseUrl: 'https://example.com/licenses/resolved.txt',
        repositoryCommit: COMMIT,
        version: null,
        expectedLicense: 'OFL-1.1',
        tags: [],
        status: 'confirmed',
        discoveredAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
    await writeJson(join(temp, 'files', `${fileId}.json`), {
      id: fileId,
      fontVersionId: versionId,
      filename: 'Resolved.ttf',
      format: 'ttf',
      sourceUrl: OLD_URL,
      sha256: sha256(FONT_BYTES),
      fileSize: FONT_BYTES.length,
    });
    createMock.mockReset();
    createMock.mockReturnValue(fakeFont());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    setDataDir(original);
    return rm(temp, { recursive: true, force: true });
  });

  it('resolves the file URL from candidate sources, re-verifies hash, and reports skips', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = urlOf(input);
      if (url !== RESOLVED_URL) throw new Error(`unexpected request ${url}`);
      return new Response(FONT_BYTES, { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await inspectFiles();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(urlOf(fetchMock.mock.calls[0][0] as string)).toBe(RESOLVED_URL);
    const stored = JSON.parse(
      await readFile(join(temp, 'files', `${fileId}.json`), 'utf8'),
    ) as { technical: Record<string, unknown> };
    expect(stored.technical).toMatchObject({
      status: 'parsed',
      unitsPerEm: 1000,
      glyphCount: 42,
    });
    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'file-inspect-report.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(report).toMatchObject({
      selected: 1,
      skipped: 0,
      updated: 1,
      parsed: 1,
      failed: 0,
      downloadFailures: [],
      skips: [],
    });

    const secondFetch = vi.fn();
    vi.stubGlobal('fetch', secondFetch);
    await inspectFiles();
    expect(secondFetch).not.toHaveBeenCalled();
    const secondReport = JSON.parse(
      await readFile(join(temp, 'imports', 'file-inspect-report.json'), 'utf8'),
    ) as { selected: number; skipped: number; skips: Array<Record<string, unknown>> };
    expect(secondReport.selected).toBe(0);
    expect(secondReport.skipped).toBe(1);
    expect(secondReport.skips).toEqual([
      { fileId, filename: 'Resolved.ttf', reason: 'already parsed' },
    ]);
  });

  it('keeps records untouched when re-verified hash mismatches', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(Buffer.from('tampered bytes'), { status: 200 })),
    );
    const before = await readFile(join(temp, 'files', `${fileId}.json`), 'utf8');
    await expect(inspectFiles()).rejects.toThrow(/SHA-256 mismatch/);
    expect(await readFile(join(temp, 'files', `${fileId}.json`), 'utf8')).toBe(before);
  });

  it('records unsafe URL and missing sourceUrl download failures without throwing', async () => {
    await writeJson(join(temp, 'files', `${fileId}.json`), {
      id: fileId,
      fontVersionId: 'ver_unlinked',
      filename: 'Unsafe.ttf',
      format: 'ttf',
      sourceUrl: 'http://example.com/insecure.ttf',
      sha256: sha256(FONT_BYTES),
      fileSize: FONT_BYTES.length,
    });
    await writeJson(join(temp, 'files', 'file_missing.json'), {
      id: 'file_missing',
      fontVersionId: 'ver_missing',
      filename: 'Missing.ttf',
      format: 'ttf',
      sourceUrl: '',
      sha256: sha256(FONT_BYTES),
      fileSize: FONT_BYTES.length,
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await inspectFiles();
    expect(fetchMock).not.toHaveBeenCalled();
    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'file-inspect-report.json'), 'utf8'),
    ) as {
      selected: number;
      updated: number;
      parsed: number;
      failed: number;
      downloadFailures: Array<{ fileId: string; reason: string }>;
    };
    expect(report.selected).toBe(2);
    expect(report.parsed).toBe(0);
    expect(report.failed).toBe(1);
    expect(report.updated).toBe(1);
    expect(report.downloadFailures).toHaveLength(2);
    expect(
      report.downloadFailures.find((item) => item.fileId === fileId)?.reason,
    ).toContain('Refusing unsafe URL');
    expect(
      report.downloadFailures.find((item) => item.fileId === 'file_missing')?.reason,
    ).toContain('missing sourceUrl');
    const missingStored = JSON.parse(
      await readFile(join(temp, 'files', 'file_missing.json'), 'utf8'),
    ) as { technical: { status: string; error: string } };
    expect(missingStored.technical).toMatchObject({
      status: 'failed',
      error: 'Missing sourceUrl for technical profile',
    });
    const unsafeStored = JSON.parse(
      await readFile(join(temp, 'files', `${fileId}.json`), 'utf8'),
    ) as { technical?: unknown };
    expect(unsafeStored.technical).toBeUndefined();
  });
});
