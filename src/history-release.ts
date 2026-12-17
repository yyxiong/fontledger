import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  HistoryArtifactRecord,
  HistoryReleaseSnapshotRecord,
} from './schema.js';
import type { LicenseSnapshotRecord } from './license-snapshot-schema.js';
import type {
  Correction,
  Evidence,
  Family,
  FontFile,
  HistoryArtifact,
  HistoryFamilySnapshot,
  HistoryReleaseSnapshot,
  HistoryRuleStatusCounts,
  License,
  Manifest,
  ReviewEvent,
  UsageRule,
  Version,
} from './types.js';
import { getDataDir, readJsonSafe, sha256, stableStringify, writeJson } from './util.js';

export const HISTORY_RELEASES_DIR = 'history/releases';

const RELEASE_TAG_RE = /^data-v[0-9][0-9A-Za-z.-]*$/;

export function compareReleaseSnapshotFiles(a: string, b: string): number {
  const parts = (file: string): number[] | null => {
    const match = (file.split('/').pop() ?? file).match(/^data-v(\d+)\.(\d+)\.(\d+)\.json$/);
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
  };
  const left = parts(a);
  const right = parts(b);
  if (!left || !right) return a.localeCompare(b);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2] || a.localeCompare(b);
}

export interface ReleaseBundleInput {
  manifest: Manifest;
  generatedAt: string;
  families: Family[];
  versions: Version[];
  files: FontFile[];
  licenses: License[];
  evidence: Evidence[];
  usageRules: UsageRule[];
  reviewHistory: ReviewEvent[];
  licenseSnapshots: LicenseSnapshotRecord[];
}

export type { HistoryArtifact, HistoryFamilySnapshot, HistoryReleaseSnapshot };

export interface FreshnessLike {
  upstreamPending?: boolean;
  reasons?: string[];
}

export interface FamilySnapshotInput {
  families: Family[];
  versions: Version[];
  evidence: Evidence[];
  usageRules: UsageRule[];
  reviewHistory: ReviewEvent[];
  licenseSnapshots: LicenseSnapshotRecord[];
  corrections: Correction[];
  freshness: Record<string, FreshnessLike>;
}

export interface ReleaseSnapshotInput extends FamilySnapshotInput {
  release: string;
  datasetSha256: string;
  generatedAt: string;
}

function validTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

function latestTimestamp(values: Iterable<string | null | undefined>): string | null {
  let best: string | null = null;
  let bestMs = -Infinity;
  for (const value of values) {
    const stamp = validTimestamp(value);
    if (!stamp) continue;
    const ms = Date.parse(stamp);
    if (ms > bestMs || (ms === bestMs && best !== null && stamp > best)) {
      best = stamp;
      bestMs = ms;
    }
  }
  return best;
}

function earliestTimestamp(values: Iterable<string | null | undefined>): string | null {
  let best: string | null = null;
  let bestMs = Infinity;
  for (const value of values) {
    const stamp = validTimestamp(value);
    if (!stamp) continue;
    const ms = Date.parse(stamp);
    if (ms < bestMs || (ms === bestMs && best !== null && stamp < best)) {
      best = stamp;
      bestMs = ms;
    }
  }
  return best;
}

function emptyRuleStatusCounts(): HistoryRuleStatusCounts {
  return { allowed: 0, conditional: 0, restricted: 0, unknown: 0, conflicting: 0 };
}

export function buildReleaseBundle(input: ReleaseBundleInput): Record<string, unknown> {
  return {
    schemaVersion: input.manifest.schemaVersion,
    pipelineVersion: input.manifest.pipelineVersion,
    generatedAt: input.generatedAt,
    families: input.families,
    versions: input.versions,
    files: input.files,
    licenses: input.licenses,
    evidence: input.evidence,
    usageRules: input.usageRules,
    reviewHistory: input.reviewHistory,
    licenseSnapshots: input.licenseSnapshots,
  };
}

export function datasetBundleSha256(bundle: Record<string, unknown>): string {
  return sha256(stableStringify(bundle));
}

export function buildFamilySnapshots(input: FamilySnapshotInput): HistoryFamilySnapshot[] {
  const versionsByFamily = new Map<string, Version[]>();
  for (const version of input.versions) {
    const list = versionsByFamily.get(version.fontFamilyId) || [];
    list.push(version);
    versionsByFamily.set(version.fontFamilyId, list);
  }

  const rulesByVersion = new Map<string, UsageRule[]>();
  for (const rule of input.usageRules) {
    const list = rulesByVersion.get(rule.fontVersionId) || [];
    list.push(rule);
    rulesByVersion.set(rule.fontVersionId, list);
  }

  const eventsByFamily = new Map<string, ReviewEvent[]>();
  for (const event of input.reviewHistory) {
    if (!event.familyId) continue;
    const list = eventsByFamily.get(event.familyId) || [];
    list.push(event);
    eventsByFamily.set(event.familyId, list);
  }

  const correctionsByFamily = new Map<string, Correction[]>();
  for (const correction of input.corrections) {
    const list = correctionsByFamily.get(correction.familyId) || [];
    list.push(correction);
    correctionsByFamily.set(correction.familyId, list);
  }

  const evidenceById = new Map(input.evidence.map((item) => [item.id, item]));
  const snapshotsByEvidenceId = new Map<string, LicenseSnapshotRecord[]>();
  const snapshotsByContentHash = new Map<string, LicenseSnapshotRecord[]>();
  for (const snapshot of input.licenseSnapshots) {
    if (snapshot.evidenceId) {
      const list = snapshotsByEvidenceId.get(snapshot.evidenceId) || [];
      list.push(snapshot);
      snapshotsByEvidenceId.set(snapshot.evidenceId, list);
    }
    const byHash = snapshotsByContentHash.get(snapshot.contentHash) || [];
    byHash.push(snapshot);
    snapshotsByContentHash.set(snapshot.contentHash, byHash);
  }

  return [...input.families]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((family) => {
      const versions = versionsByFamily.get(family.id) || [];
      const versionIds = new Set(versions.map((version) => version.id));
      const rules = input.usageRules.filter((rule) => versionIds.has(rule.fontVersionId));
      const events = eventsByFamily.get(family.id) || [];
      const conflicts = events.filter(
        (event) => event.kind === 'conflict' && event.status === 'pending',
      );

      const evidenceIds = new Set<string>();
      for (const version of versions) {
        for (const id of version.evidenceIds || []) evidenceIds.add(id);
      }
      for (const rule of rules) {
        for (const id of rule.evidenceIds || []) evidenceIds.add(id);
      }
      for (const event of events) {
        for (const id of event.evidenceIds || []) evidenceIds.add(id);
      }
      const familyEvidence = [...evidenceIds]
        .map((id) => evidenceById.get(id))
        .filter((item): item is Evidence => Boolean(item));

      const licenseHashes = new Set<string>();
      for (const item of familyEvidence) {
        for (const snapshot of snapshotsByEvidenceId.get(item.id) || []) {
          licenseHashes.add(snapshot.normalizedHash);
        }
        for (const snapshot of snapshotsByContentHash.get(item.contentHash) || []) {
          licenseHashes.add(snapshot.normalizedHash);
        }
      }

      const ruleStatusCounts = emptyRuleStatusCounts();
      for (const rule of rules) {
        ruleStatusCounts[rule.status] += 1;
      }

      const corrections = correctionsByFamily.get(family.id) || [];
      const freshness = input.freshness[family.id];
      const pendingCount = freshness?.upstreamPending
        ? Math.max(1, freshness.reasons?.length ?? 0)
        : 0;

      return {
        familyId: family.id,
        versionCount: versions.length,
        latestVersionAt: latestTimestamp(
          versions.map((version) => version.commitDate ?? version.releasedAt ?? null),
        ),
        evidenceCount: familyEvidence.length,
        lastEvidenceAt: latestTimestamp(familyEvidence.map((item) => item.retrievedAt)),
        lastVerifiedAt: latestTimestamp(
          familyEvidence.flatMap((item) => [item.retrievedAt, item.verifiedAt]),
        ),
        licenseSnapshotHashes: [...licenseHashes].sort(),
        ruleStatusCounts,
        openConflictCount: conflicts.length,
        oldestOpenConflictAt: earliestTimestamp(conflicts.map((event) => event.date)),
        pendingCount,
        correctionSubmittedCount: corrections.length,
        correctionAppliedCount: corrections.filter((item) => item.status === 'applied').length,
      };
    });
}

export function buildReleaseSnapshot(input: ReleaseSnapshotInput): HistoryReleaseSnapshot {
  if (!RELEASE_TAG_RE.test(input.release)) {
    throw new Error(`invalid release tag: ${input.release}`);
  }
  if (!Number.isFinite(Date.parse(input.generatedAt))) {
    throw new Error(`invalid generatedAt timestamp: ${input.generatedAt}`);
  }
  return HistoryReleaseSnapshotRecord.parse({
    schemaVersion: 1,
    release: input.release,
    datasetSha256: input.datasetSha256,
    generatedAt: input.generatedAt,
    families: buildFamilySnapshots(input),
  });
}

export function buildHistoryArtifact(
  snapshots: HistoryReleaseSnapshot[],
): HistoryArtifact {
  const sorted = [...snapshots].sort(
    (a, b) =>
      Date.parse(a.generatedAt) - Date.parse(b.generatedAt) ||
      a.release.localeCompare(b.release),
  );
  return HistoryArtifactRecord.parse({
    schemaVersion: 1,
    dataSince: sorted.length ? sorted[0].generatedAt : null,
    generatedAt: sorted.length ? sorted[sorted.length - 1].generatedAt : null,
    releases: sorted,
  });
}

export async function loadReleaseSnapshots(
  dataDir = getDataDir(),
): Promise<HistoryReleaseSnapshot[]> {
  const dir = join(dataDir, HISTORY_RELEASES_DIR);
  let files: string[];
  try {
    files = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const snapshots: HistoryReleaseSnapshot[] = [];
  for (const file of files) {
    const raw = await readFile(join(dir, file), 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new Error(`${HISTORY_RELEASES_DIR}/${file}: invalid JSON (${String(error)})`);
    }
    const result = HistoryReleaseSnapshotRecord.safeParse(parsed);
    if (!result.success) {
      throw new Error(
        `${HISTORY_RELEASES_DIR}/${file}: schema error: ${result.error.issues
          .map((issue) => issue.message)
          .join('; ')}`,
      );
    }
    if (`${result.data.release}.json` !== file) {
      throw new Error(
        `${HISTORY_RELEASES_DIR}/${file}: filename does not match release ${result.data.release}`,
      );
    }
    snapshots.push(result.data);
  }
  return snapshots;
}

export async function writeReleaseSnapshot(
  snapshot: HistoryReleaseSnapshot,
): Promise<{ written: boolean; path: string }> {
  const path = join(getDataDir(), HISTORY_RELEASES_DIR, `${snapshot.release}.json`);
  const next = stableStringify(snapshot);
  const existing = await readJsonSafe<unknown>(path);
  if (existing !== null) {
    const current = stableStringify(existing);
    if (current === next) return { written: false, path };
    throw new Error(
      `history release snapshot ${snapshot.release} already exists with different content; snapshots are append-only`,
    );
  }
  await writeJson(path, snapshot);
  return { written: true, path };
}

export function validateReleaseSnapshotFile(input: {
  fileName: string;
  raw: string;
  parsed: unknown;
  familyIds: Set<string>;
  previous?: { release: string; generatedAt: string };
}): string[] {
  const errors: string[] = [];
  const result = HistoryReleaseSnapshotRecord.safeParse(input.parsed);
  if (!result.success) {
    errors.push(
      `${HISTORY_RELEASES_DIR}/${input.fileName}: schema error: ${result.error.issues
        .map((issue) => issue.message)
        .join('; ')}`,
    );
    return errors;
  }
  const snapshot = result.data;
  if (`${snapshot.release}.json` !== input.fileName) {
    errors.push(
      `${HISTORY_RELEASES_DIR}/${input.fileName}: filename does not match release ${snapshot.release}`,
    );
  }
  if (stableStringify(input.parsed) !== input.raw) {
    errors.push(`${HISTORY_RELEASES_DIR}/${input.fileName}: not deterministic`);
  }
  if (input.previous) {
    if (snapshot.release === input.previous.release) {
      errors.push(
        `${HISTORY_RELEASES_DIR}/${input.fileName}: duplicate release ${snapshot.release}`,
      );
    }
    if (Date.parse(snapshot.generatedAt) < Date.parse(input.previous.generatedAt)) {
      errors.push(
        `${HISTORY_RELEASES_DIR}/${input.fileName}: generatedAt is earlier than previous snapshot`,
      );
    }
  }
  const seenFamilies = new Set<string>();
  for (const family of snapshot.families) {
    if (seenFamilies.has(family.familyId)) {
      errors.push(
        `${HISTORY_RELEASES_DIR}/${input.fileName}: duplicate family ${family.familyId}`,
      );
    }
    seenFamilies.add(family.familyId);
    if (input.familyIds.size > 0 && !input.familyIds.has(family.familyId)) {
      errors.push(
        `${HISTORY_RELEASES_DIR}/${input.fileName}: unknown familyId ${family.familyId}`,
      );
    }
  }
  return errors;
}
