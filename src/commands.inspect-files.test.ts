import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createMock = vi.fn();

vi.mock('fontkit', () => ({
  create: (...args: unknown[]) => createMock(...args),
}));

import { inspectFiles } from './commands.js';
import { getDataDir, setDataDir, sha256, writeJson } from './util.js';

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

describe('inspect-files command (mocked network)', () => {
  let temp: string;
  let original: string;
  let fileId: string;
  const fontBytes = Buffer.from('fake font bytes');
  const fileRecord = {
    id: 'file_test',
    fontVersionId: 'ver_test',
    filename: 'Test-Regular.ttf',
    format: 'ttf',
    sourceUrl: 'https://raw.githubusercontent.com/google/fonts/abcdef0/ofl/test/Test-Regular.ttf',
    sha256: sha256(fontBytes),
    fileSize: fontBytes.length,
  };

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-inspect-files-'));
    setDataDir(temp);
    fileId = fileRecord.id;
    await writeJson(join(temp, 'families', 'fam_test.json'), {
      id: 'fam_test',
      name: 'Test Sans',
      normalizedName: 'test sans',
    });
    await writeJson(join(temp, 'versions', 'ver_test.json'), {
      id: 'ver_test',
      fontFamilyId: 'fam_test',
    });
    await writeJson(join(temp, 'files', `${fileId}.json`), fileRecord);
    createMock.mockReset();
    createMock.mockReturnValue(fakeFont());
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  it('verifies the hash and writes a parsed technical profile', async () => {
    const fetchMock = vi.fn(async () => new Response(fontBytes, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await inspectFiles();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const stored = JSON.parse(
      await readFile(join(temp, 'files', `${fileId}.json`), 'utf8'),
    ) as Record<string, unknown>;
    expect(stored).toMatchObject({
      id: fileId,
      sha256: sha256(fontBytes),
      technical: {
        status: 'parsed',
        unitsPerEm: 1000,
        glyphCount: 42,
        fsType: 4,
        error: null,
      },
    });
    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'file-inspect-report.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(report).toMatchObject({ selected: 1, updated: 1, parsed: 1, failed: 0 });
  });

  it('skips parsed records unless forced', async () => {
    await writeJson(join(temp, 'files', `${fileId}.json`), {
      ...fileRecord,
      technical: { status: 'parsed' },
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await inspectFiles();
    expect(fetchMock).not.toHaveBeenCalled();

    const fetchOk = vi.fn(async () => new Response(fontBytes, { status: 200 }));
    vi.stubGlobal('fetch', fetchOk);
    await inspectFiles({ force: true });
    expect(fetchOk).toHaveBeenCalledTimes(1);
  });

  it('refuses to update records when the downloaded hash mismatches', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(Buffer.from('tampered bytes'), { status: 200 })),
    );

    await expect(inspectFiles()).rejects.toThrow(/SHA-256 mismatch/);
    const stored = JSON.parse(
      await readFile(join(temp, 'files', `${fileId}.json`), 'utf8'),
    ) as Record<string, unknown>;
    expect(stored.technical).toBeUndefined();
  });

  it('records parse failures as explicit unknown profiles', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(fontBytes, { status: 200 })),
    );
    createMock.mockImplementation(() => {
      throw new Error('corrupt font');
    });

    await inspectFiles();

    const stored = JSON.parse(
      await readFile(join(temp, 'files', `${fileId}.json`), 'utf8'),
    ) as { technical: Record<string, unknown> };
    expect(stored.technical).toMatchObject({
      status: 'failed',
      unitsPerEm: null,
      glyphCount: null,
      tables: null,
      features: null,
      axes: null,
      namedInstances: null,
      error: 'corrupt font',
    });
  });

  it('filters by family name and id', async () => {
    const second = {
      ...fileRecord,
      id: 'file_other',
      fontVersionId: 'ver_other',
      filename: 'Other.ttf',
    };
    await writeJson(join(temp, 'files', 'file_other.json'), second);
    const fetchMock = vi.fn(async () => new Response(fontBytes, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await inspectFiles({ id: 'file_other' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const other = JSON.parse(
      await readFile(join(temp, 'files', 'file_other.json'), 'utf8'),
    ) as { technical: { status: string } };
    expect(other.technical.status).toBe('parsed');

    await inspectFiles({ family: 'test sans', force: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the old record when download fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 404 })));

    await inspectFiles();

    const stored = JSON.parse(
      await readFile(join(temp, 'files', `${fileId}.json`), 'utf8'),
    ) as Record<string, unknown>;
    expect(stored.technical).toBeUndefined();
    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'file-inspect-report.json'), 'utf8'),
    ) as { downloadFailures: unknown[] };
    expect(report.downloadFailures).toHaveLength(1);
  });
});
