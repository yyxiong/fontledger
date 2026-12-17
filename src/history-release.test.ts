import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HistoryArtifactRecord,
  HistoryReleaseSnapshotRecord,
} from './schema.js';
import {
  HISTORY_RELEASES_DIR,
  buildFamilySnapshots,
  buildHistoryArtifact,
  buildReleaseSnapshot,
  writeReleaseSnapshot,
} from './history-release.js';
import type { LicenseSnapshotRecord } from './license-snapshot-schema.js';
import type {
  Correction,
  Evidence,
  Family,
  Manifest,
  ReviewEvent,
  UsageRule,
  Version,
} from './types.js';
import { getDataDir, setDataDir, stableStringify } from './util.js';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const HASH_D = 'd'.repeat(64);

const family: Family = {
  id: 'fam_test',
  name: 'Test Sans',
  normalizedName: 'test sans',
  aliases: [],
  tags: [],
  rights: 'own-cc0',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const manifest: Manifest = {
  schemaVersion: '1.0',
  pipelineVersion: '0.1',
  lastCleanedAt: '2026-12-15T00:00:00.000Z',
  sourcesPinned: 0,
  records: {},
};

const versions: Version[] = [
  {
    id: 'ver_old',
    fontFamilyId: 'fam_test',
    version: '1.0',
    repositoryCommit: 'aaaaaaaaaaaa',
    commitDate: '2024-01-02T00:00:00Z',
    sourceType: 'official_repository',
    verificationStatus: 'needs_review',
    evidenceIds: ['ev_old'],
    createdAt: '2026-12-03T00:00:00.000Z',
  },
  {
    id: 'ver_new',
    fontFamilyId: 'fam_test',
    version: null,
    repositoryCommit: 'bbbbbbbbbbbb',
    commitDate: '2026-09-30T09:54:00Z',
    sourceType: 'official_repository',
    verificationStatus: 'conflicting',
    conflict: { type: 'source_mismatch', materiality: 'substantive', note: 'diff' },
    evidenceIds: ['ev_new'],
    createdAt: '2026-12-03T00:00:00.000Z',
  },
];

const evidence: Evidence[] = [
  {
    id: 'ev_old',
    sourceId: 'src',
    sourceType: 'license_file',
    sourceUrl: 'https://example.com/old/OFL.txt',
    contentHash: HASH_A,
    retrievedAt: '2026-12-03T02:00:00.000Z',
    verifiedAt: '2026-12-04T02:00:00.000Z',
    verificationStatus: 'community_submitted',
    textStorage: 'external_only',
    rights: 'third-party-original',
  },
  {
    id: 'ev_new',
    sourceId: 'src',
    sourceType: 'license_file',
    sourceUrl: 'https://example.com/new/OFL.txt',
    contentHash: HASH_B,
    retrievedAt: '2026-12-11T02:00:00.000Z',
    verifiedAt: null,
    verificationStatus: 'community_submitted',
    textStorage: 'external_only',
    rights: 'third-party-original',
  },
];

const rules: UsageRule[] = [
  {
    id: 'rule_1',
    fontVersionId: 'ver_new',
    licenseId: 'lic_1',
    dimension: 'commercial_website',
    status: 'conditional',
    conditions: ['keep notice'],
    evidenceIds: ['ev_new'],
    ruleVersion: 'v1',
    reviewedAt: null,
  },
  {
    id: 'rule_2',
    fontVersionId: 'ver_old',
    licenseId: 'lic_1',
    dimension: 'mobile_app',
    status: 'allowed',
    conditions: [],
    evidenceIds: ['ev_old'],
    ruleVersion: 'v1',
    reviewedAt: null,
  },
  {
    id: 'rule_3',
    fontVersionId: 'ver_new',
    licenseId: 'lic_1',
    dimension: 'template',
    status: 'unknown',
    conditions: [],
    evidenceIds: ['ev_new'],
    ruleVersion: 'v1',
    reviewedAt: null,
  },
];

const reviewHistory: ReviewEvent[] = [
  {
    id: 'rev_0000000000000001',
    familyId: 'fam_test',
    versionId: 'ver_new',
    date: '2026-09-30T09:54:00Z',
    source: 'upstream',
    kind: 'conflict',
    summary: 'Unresolved conflict',
    status: 'pending',
    evidenceIds: ['ev_new'],
    issueUrl: null,
    pullRequestUrl: null,
    reviewer: null,
    reason: null,
    origin: 'generated',
  },
];

const snapshots = [
  { evidenceId: 'ev_old', contentHash: HASH_A, normalizedHash: HASH_C },
  { evidenceId: 'ev_new', contentHash: HASH_B, normalizedHash: HASH_D },
] as unknown as LicenseSnapshotRecord[];

const correction = {
  id: 'corr_1',
  familyId: 'fam_test',
  status: 'applied',
} as unknown as Correction;

const baseSnapshotInput = {
  release: 'data-v0.8.0',
  datasetSha256: HASH_A,
  generatedAt: '2026-12-15T00:00:00.000Z',
  families: [family],
  versions,
  evidence,
  usageRules: rules,
  reviewHistory,
  licenseSnapshots: snapshots,
  corrections: [correction],
  freshness: { fam_test: { upstreamPending: true, reasons: ['commit', 'license_hash'] } },
};

let tempDir: string | null = null;
const originalDataDir = getDataDir();

afterEach(async () => {
  setDataDir(originalDataDir);
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

describe('history release snapshot schema', () => {
  it('accepts a valid release snapshot and rejects invalid release or timestamp', () => {
    const snapshot = buildReleaseSnapshot(baseSnapshotInput);
    expect(HistoryReleaseSnapshotRecord.safeParse(snapshot).success).toBe(true);
    expect(
      HistoryReleaseSnapshotRecord.safeParse({ ...snapshot, release: '../escape' }).success,
    ).toBe(false);
    expect(
      HistoryReleaseSnapshotRecord.safeParse({ ...snapshot, generatedAt: 'not-a-date' }).success,
    ).toBe(false);
  });

  it('rejects invalid history artifacts', () => {
    expect(HistoryArtifactRecord.safeParse({ schemaVersion: 1, releases: [] }).success).toBe(
      false,
    );
  });
});

describe('history family snapshots', () => {
  it('derives sourced facts without inventing missing timestamps', () => {
    const [row] = buildFamilySnapshots(baseSnapshotInput);
    expect(row.familyId).toBe('fam_test');
    expect(row.versionCount).toBe(2);
    expect(row.latestVersionAt).toBe('2026-09-30T09:54:00Z');
    expect(row.evidenceCount).toBe(2);
    expect(row.lastEvidenceAt).toBe('2026-12-11T02:00:00.000Z');
    expect(row.lastVerifiedAt).toBe('2026-12-11T02:00:00.000Z');
    expect(row.licenseSnapshotHashes).toEqual([HASH_C, HASH_D]);
    expect(row.ruleStatusCounts).toEqual({
      allowed: 1,
      conditional: 1,
      restricted: 0,
      unknown: 1,
      conflicting: 0,
    });
    expect(row.openConflictCount).toBe(1);
    expect(row.oldestOpenConflictAt).toBe('2026-09-30T09:54:00Z');
    expect(row.pendingCount).toBe(2);
    expect(row.correctionSubmittedCount).toBe(1);
    expect(row.correctionAppliedCount).toBe(1);
  });

  it('uses null for missing dates and does not count absent evidence', () => {
    const [row] = buildFamilySnapshots({
      ...baseSnapshotInput,
      versions: [
        {
          ...versions[1],
          id: 'ver_nodate',
          commitDate: undefined,
          releasedAt: undefined,
          evidenceIds: ['ev_missing'],
          verificationStatus: 'needs_review',
          conflict: undefined,
        },
      ],
      evidence: [],
      reviewHistory: [],
      usageRules: [],
      licenseSnapshots: [],
      corrections: [],
      freshness: {},
    });
    expect(row.versionCount).toBe(1);
    expect(row.latestVersionAt).toBeNull();
    expect(row.evidenceCount).toBe(0);
    expect(row.lastEvidenceAt).toBeNull();
    expect(row.lastVerifiedAt).toBeNull();
    expect(row.openConflictCount).toBe(0);
    expect(row.oldestOpenConflictAt).toBeNull();
    expect(row.pendingCount).toBe(0);
  });
});

describe('history release persistence', () => {
  it('writes idempotently and refuses to rewrite an existing snapshot', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'fontledger-history-release-'));
    setDataDir(tempDir);
    const snapshot = buildReleaseSnapshot(baseSnapshotInput);
    expect((await writeReleaseSnapshot(snapshot)).written).toBe(true);
    expect((await writeReleaseSnapshot(snapshot)).written).toBe(false);
    await expect(
      writeReleaseSnapshot({
        ...snapshot,
        datasetSha256: HASH_B,
      }),
    ).rejects.toThrow(/append-only/);
  });

  it('builds an ordered artifact with dataSince from the earliest real snapshot', () => {
    const later = buildReleaseSnapshot(baseSnapshotInput);
    const earlier = buildReleaseSnapshot({
      ...baseSnapshotInput,
      release: 'data-v0.7.0',
      generatedAt: '2026-12-01T00:00:00.000Z',
      datasetSha256: HASH_B,
    });
    const artifact = buildHistoryArtifact([later, earlier]);
    expect(artifact.dataSince).toBe('2026-12-01T00:00:00.000Z');
    expect(artifact.generatedAt).toBe('2026-12-15T00:00:00.000Z');
    expect(artifact.releases.map((item) => item.release)).toEqual([
      'data-v0.7.0',
      'data-v0.8.0',
    ]);
    expect(HistoryArtifactRecord.safeParse(artifact).success).toBe(true);
    expect(buildHistoryArtifact([])).toEqual({
      schemaVersion: 1,
      dataSince: null,
      generatedAt: null,
      releases: [],
    });
  });
});

describe('release snapshot validation helper', () => {
  it('orders release snapshot filenames by semantic version instead of lexicographically', async () => {
    const { compareReleaseSnapshotFiles } = await import('./history-release.js');
    expect(
      ['data-v0.10.0.json', 'data-v0.9.0.json', 'data-v0.8.0.json', 'data-v0.11.0.json'].sort(
        compareReleaseSnapshotFiles,
      ),
    ).toEqual(['data-v0.8.0.json', 'data-v0.9.0.json', 'data-v0.10.0.json', 'data-v0.11.0.json']);
  });

  it('detects filename, determinism, reference, and ordering errors', async () => {
    const { validateReleaseSnapshotFile } = await import('./history-release.js');
    const snapshot = buildReleaseSnapshot(baseSnapshotInput);
    const raw = stableStringify(snapshot);
    const familyIds = new Set(['fam_test']);
    expect(
      validateReleaseSnapshotFile({
        fileName: 'data-v0.8.0.json',
        raw,
        parsed: snapshot,
        familyIds,
      }),
    ).toEqual([]);
    expect(
      validateReleaseSnapshotFile({
        fileName: 'data-v0.7.0.json',
        raw,
        parsed: snapshot,
        familyIds,
      }).join('\n'),
    ).toContain('filename does not match');
    expect(
      validateReleaseSnapshotFile({
        fileName: 'data-v0.8.0.json',
        raw: raw.replace(/\n/g, '\r\n'),
        parsed: snapshot,
        familyIds,
      }).join('\n'),
    ).toContain('not deterministic');
    expect(
      validateReleaseSnapshotFile({
        fileName: 'data-v0.8.0.json',
        raw,
        parsed: {
          ...snapshot,
          families: [{ ...snapshot.families[0], familyId: 'fam_missing' }],
        },
        familyIds,
      }).join('\n'),
    ).toContain('unknown familyId');
    expect(
      validateReleaseSnapshotFile({
        fileName: 'data-v0.8.0.json',
        raw,
        parsed: snapshot,
        familyIds,
        previous: { release: 'data-v0.7.0', generatedAt: '2026-12-16T00:00:00.000Z' },
      }).join('\n'),
    ).toContain('earlier than previous snapshot');
    expect(
      validateReleaseSnapshotFile({
        fileName: 'data-v0.8.0.json',
        raw,
        parsed: {
          ...snapshot,
          families: [...snapshot.families, snapshot.families[0]],
        },
        familyIds,
      }).join('\n'),
    ).toContain('duplicate family');
  });
});

describe('release bundle hash', () => {
  it('keeps dataset bundle fields stable for snapshot and release', async () => {
    const { buildReleaseBundle, datasetBundleSha256 } = await import('./history-release.js');
    const bundle = buildReleaseBundle({
      manifest,
      generatedAt: '2026-12-15T00:00:00.000Z',
      families: [family],
      versions,
      files: [],
      licenses: [],
      evidence,
      usageRules: rules,
      reviewHistory,
      licenseSnapshots: snapshots,
    });
    expect(bundle.schemaVersion).toBe('1.0');
    expect(bundle.generatedAt).toBe('2026-12-15T00:00:00.000Z');
    expect(datasetBundleSha256(bundle)).toMatch(/^[a-f0-9]{64}$/);
    expect(datasetBundleSha256({ ...bundle })).toBe(datasetBundleSha256(bundle));
  });
});
