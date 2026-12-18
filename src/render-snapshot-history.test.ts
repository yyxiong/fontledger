import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildRenderSnapshotHistory,
  recordRenderSnapshotHistory,
  validateRenderSnapshotHistoryFile,
  writeRenderSnapshotHistory,
} from './render-snapshot-history.js';
import { RenderSnapshotHistoryRecord } from './schema.js';
import { getDataDir, setDataDir, sha256, stableStringify, writeJson } from './util.js';

const DATASET_SHA = 'a'.repeat(64);
const MANIFEST_SHA = 'b'.repeat(64);

function sampleManifest() {
  return {
    schemaVersion: 1,
    release: 'data-v0.10.0',
    datasetSha256: DATASET_SHA,
    generatedAt: '2026-12-17T16:58:38.112Z',
    engine: {
      renderer: 'harfbuzzjs-outline-svg',
      harfbuzzjs: '1.6.4',
      harfbuzz: '15.0.0',
      node: 'v26.3.0',
      browserRasterization: 'not_applied',
    },
    boundaries: { pixelIdentical: false },
    scripts: [{ id: 'latin', scriptTag: 'Latn', direction: 'ltr', sample: 'Hamburgefonstiv' }],
    families: {
      fam_b: { status: 'unavailable', checks: [] },
      fam_a: {
        status: 'ready',
        checks: [
          {
            script: 'latin',
            status: 'pass',
            issues: [],
            snapshots: [
              { status: 'pass', issues: [], bytes: 100 },
              { status: 'pass', issues: [], bytes: 150 },
            ],
          },
          {
            script: 'arabic',
            status: 'fail',
            issues: ['notdef_glyph'],
            snapshots: [{ status: 'fail', issues: ['notdef_glyph'] }],
          },
          {
            script: 'cjk',
            status: 'not_supported',
            issues: ['missing_glyphs'],
            snapshots: [],
          },
        ],
      },
      fam_c: {
        status: 'ready',
        checks: [
          {
            script: 'latin',
            status: 'known_issue',
            issues: ['no_outline'],
            snapshots: [{ status: 'known_issue', issues: ['no_outline'] }],
          },
        ],
      },
    },
  };
}

let tempDir: string | null = null;
const originalDataDir = getDataDir();

afterEach(async () => {
  setDataDir(originalDataDir);
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe('render snapshot history aggregation', () => {
  it('aggregates only counts, bytes, statuses and issue codes per script', () => {
    const record = buildRenderSnapshotHistory({
      manifest: sampleManifest(),
      manifestSha256: MANIFEST_SHA,
    });
    expect(RenderSnapshotHistoryRecord.safeParse(record).success).toBe(true);
    expect(record.release).toBe('data-v0.10.0');
    expect(record.datasetSha256).toBe(DATASET_SHA);
    expect(record.manifestSha256).toBe(MANIFEST_SHA);
    expect(record.engine.browserRasterization).toBe('not_applied');
    expect(record.summary).toEqual({
      families: 3,
      familiesWithSnapshots: 2,
      snapshots: 4,
      snapshotBytes: 250,
      familyStatusCounts: { ready: 2, unavailable: 1 },
      statusCounts: { pass: 1, fail: 1, known_issue: 1, not_supported: 1 },
      scriptClasses: ['arabic', 'latin'],
      issueCounts: { no_outline: 1, notdef_glyph: 1 },
    });
    expect(record.scripts).toEqual([
      {
        script: 'arabic',
        families: 1,
        familiesWithSnapshot: 1,
        familiesWithPass: 0,
        snapshots: 1,
        totalBytes: 0,
        statusCounts: { pass: 0, fail: 1, known_issue: 0, not_supported: 0 },
        issueCounts: { notdef_glyph: 1 },
      },
      {
        script: 'cjk',
        families: 1,
        familiesWithSnapshot: 0,
        familiesWithPass: 0,
        snapshots: 0,
        totalBytes: 0,
        statusCounts: { pass: 0, fail: 0, known_issue: 0, not_supported: 1 },
        issueCounts: {},
      },
      {
        script: 'latin',
        families: 2,
        familiesWithSnapshot: 2,
        familiesWithPass: 1,
        snapshots: 3,
        totalBytes: 250,
        statusCounts: { pass: 1, fail: 0, known_issue: 1, not_supported: 0 },
        issueCounts: { no_outline: 1 },
      },
    ]);
    expect(JSON.stringify(record)).not.toContain('Hamburgefonstiv');
  });

  it('rejects invalid manifests without inventing a record', () => {
    expect(() =>
      buildRenderSnapshotHistory({
        manifest: {
          ...sampleManifest(),
          engine: { ...sampleManifest().engine, browserRasterization: 'applied' },
        },
        manifestSha256: MANIFEST_SHA,
      }),
    ).toThrow(/invalid render snapshot manifest/);
    expect(() =>
      buildRenderSnapshotHistory({
        manifest: { ...sampleManifest(), release: '../escape' },
        manifestSha256: MANIFEST_SHA,
      }),
    ).toThrow(/invalid render snapshot manifest/);
    expect(() =>
      buildRenderSnapshotHistory({ manifest: sampleManifest(), manifestSha256: 'nope' }),
    ).toThrow(/manifestSha256/);
    const duplicate = sampleManifest();
    duplicate.families.fam_c.checks.push({
      script: 'latin',
      status: 'pass',
      issues: [],
      snapshots: [],
    });
    expect(() =>
      buildRenderSnapshotHistory({ manifest: duplicate, manifestSha256: MANIFEST_SHA }),
    ).toThrow(/duplicate script/);
  });

  it('validates filename, determinism, ordering and release digest', () => {
    const record = buildRenderSnapshotHistory({
      manifest: sampleManifest(),
      manifestSha256: MANIFEST_SHA,
    });
    const raw = stableStringify(record);
    expect(
      validateRenderSnapshotHistoryFile({
        fileName: 'data-v0.10.0.json',
        raw,
        parsed: record,
        releaseDatasetSha256: DATASET_SHA,
      }),
    ).toEqual([]);
    expect(
      validateRenderSnapshotHistoryFile({
        fileName: 'data-v0.9.0.json',
        raw,
        parsed: record,
      }).join('\n'),
    ).toContain('filename does not match');
    expect(
      validateRenderSnapshotHistoryFile({
        fileName: 'data-v0.10.0.json',
        raw: raw.replace(/\n/g, '\r\n'),
        parsed: record,
      }).join('\n'),
    ).toContain('not deterministic');
    expect(
      validateRenderSnapshotHistoryFile({
        fileName: 'data-v0.10.0.json',
        raw,
        parsed: record,
        releaseDatasetSha256: 'c'.repeat(64),
      }).join('\n'),
    ).toContain('datasetSha256 does not match');
    expect(
      validateRenderSnapshotHistoryFile({
        fileName: 'data-v0.10.0.json',
        raw,
        parsed: { ...record, scripts: [...record.scripts].reverse() },
      }).join('\n'),
    ).toContain('scripts are not sorted');
  });
});

describe('render snapshot history persistence', () => {
  it('writes idempotently and refuses to overwrite with different content', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'fontledger-render-snapshot-history-'));
    setDataDir(tempDir);
    const record = buildRenderSnapshotHistory({
      manifest: sampleManifest(),
      manifestSha256: MANIFEST_SHA,
    });
    const first = await writeRenderSnapshotHistory(record);
    expect(first.written).toBe(true);
    expect(first.path).toBe(join(tempDir, 'history', 'render-snapshots', 'data-v0.10.0.json'));
    expect((await writeRenderSnapshotHistory(record)).written).toBe(false);
    await expect(
      writeRenderSnapshotHistory({ ...record, manifestSha256: 'c'.repeat(64) }),
    ).rejects.toThrow(/append-only/);
    expect(await readFile(first.path, 'utf8')).toBe(stableStringify(record));
  });

  it('records a manifest after matching the release snapshot digest', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'fontledger-render-snapshot-record-'));
    setDataDir(tempDir);
    const manifestPath = join(tempDir, 'manifest.json');
    await writeFile(manifestPath, JSON.stringify(sampleManifest(), null, 2) + '\n', 'utf8');
    await writeJson(join(tempDir, 'history', 'releases', 'data-v0.10.0.json'), {
      schemaVersion: 1,
      release: 'data-v0.10.0',
      datasetSha256: DATASET_SHA,
      generatedAt: '2026-12-17T15:18:08.923Z',
      families: [],
    });
    await recordRenderSnapshotHistory(['--manifest', manifestPath]);
    const written = JSON.parse(
      await readFile(join(tempDir, 'history', 'render-snapshots', 'data-v0.10.0.json'), 'utf8'),
    );
    expect(written.summary.snapshots).toBe(4);
    expect(written.manifestSha256).toBe(sha256(await readFile(manifestPath, 'utf8')));

    const mismatch = sampleManifest();
    mismatch.datasetSha256 = 'c'.repeat(64);
    const mismatchPath = join(tempDir, 'mismatch.json');
    await writeFile(mismatchPath, JSON.stringify(mismatch), 'utf8');
    await expect(recordRenderSnapshotHistory(['--manifest', mismatchPath])).rejects.toThrow(
      /does not match release snapshot/,
    );
    await expect(recordRenderSnapshotHistory([])).rejects.toThrow(/--manifest/);
  });
});
