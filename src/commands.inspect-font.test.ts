import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inspectFont } from './commands.js';
import { getDataDir, setDataDir } from './util.js';

const fakeFont = {
  familyName: 'Fixture Sans',
  fontRevision: 1.001,
  numGlyphs: 42,
  characterSet: Array.from({ length: 42 }, (_, i) => 65 + i),
  variationAxes: { wght: { min: 100, default: 400, max: 900 } },
  name: { getDebugName: (id: number) => (id === 5 ? 'Version 1.001' : null) },
};

vi.mock('fontkit', () => ({
  default: {
    openSync: vi.fn(() => fakeFont),
  },
}));

describe('inspectFont', () => {
  let temp: string;
  let original: string;
  let fontPath: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-font-'));
    setDataDir(temp);
    fontPath = join(temp, 'FixtureSans.ttf');
    await writeFile(fontPath, Buffer.from('fake font bytes'));
  });

  afterEach(async () => {
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  it('returns font metadata including version from name table', async () => {
    const output = await inspectFont(fontPath);
    expect(output.familyName).toBe('Fixture Sans');
    expect(output.version).toBe(1.001);
    expect(output.numGlyphs).toBe(42);
    expect(output.characterSet).toBe(42);
    expect(output.variationAxes).toMatchObject({ wght: { max: 900 } });
    expect(output.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(output.size).toBe(15);
    expect(output.note).toContain('cmap presence does not prove');
  });

  it('falls back to name table version when fontRevision is missing', async () => {
    const mod = (await import('fontkit')) as unknown as {
      default: { openSync: ReturnType<typeof vi.fn> };
    };
    mod.default.openSync.mockReturnValueOnce({
      ...fakeFont,
      fontRevision: undefined,
    });
    const output = await inspectFont(fontPath);
    expect(output.version).toBe('Version 1.001');
  });

  it('throws when no path is usable font', async () => {
    await expect(inspectFont(join(temp, 'missing.ttf'))).rejects.toThrow();
  });
});
