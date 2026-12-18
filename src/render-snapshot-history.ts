import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  HistoryReleaseSnapshotRecord,
  RenderSnapshotHistoryRecord,
} from './schema.js';
import type { RenderSnapshotHistory, RenderSnapshotStatusCounts } from './types.js';
import { getDataDir, readJsonSafe, sha256, stableStringify, writeJson } from './util.js';

export const RENDER_SNAPSHOT_HISTORY_DIR = 'history/render-snapshots';

const RELEASE_TAG_RE = /^data-v[0-9][0-9A-Za-z.-]*$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const ScriptStatus = z.enum(['pass', 'fail', 'known_issue', 'not_supported']);

const ManifestSnapshotSchema = z.object({
  status: ScriptStatus,
  issues: z.array(z.string().min(1)).default([]),
  bytes: z.number().int().nonnegative().optional(),
});

const ManifestCheckSchema = z.object({
  script: z.string().min(1),
  status: ScriptStatus,
  issues: z.array(z.string().min(1)).default([]),
  snapshots: z.array(ManifestSnapshotSchema).default([]),
});

const ManifestFamilySchema = z.object({
  status: z.enum(['ready', 'unavailable']),
  checks: z.array(ManifestCheckSchema).default([]),
});

const ManifestInputSchema = z.object({
  schemaVersion: z.literal(1),
  release: z.string().regex(RELEASE_TAG_RE),
  datasetSha256: z.string().regex(SHA256_RE),
  generatedAt: z
    .string()
    .min(1)
    .refine((value) => Number.isFinite(Date.parse(value)), { message: 'invalid ISO timestamp' }),
  engine: z.object({
    renderer: z.string().min(1),
    harfbuzzjs: z.string().min(1),
    harfbuzz: z.string().min(1),
    node: z.string().min(1),
    browserRasterization: z.literal('not_applied'),
  }),
  boundaries: z.object({
    pixelIdentical: z.literal(false),
  }),
  scripts: z.array(
    z.object({
      id: z.string().min(1),
      scriptTag: z.string().min(1),
      direction: z.string().min(1),
      sample: z.string().min(1),
    }),
  ),
  families: z.record(z.string().min(1), ManifestFamilySchema),
});

interface ScriptBucket {
  script: string;
  families: number;
  familiesWithSnapshot: number;
  familiesWithPass: number;
  snapshots: number;
  totalBytes: number;
  statusCounts: RenderSnapshotStatusCounts;
  issueCounts: Record<string, number>;
}

function emptyStatusCounts(): RenderSnapshotStatusCounts {
  return { pass: 0, fail: 0, known_issue: 0, not_supported: 0 };
}

function sortedRecord(counts: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)),
  );
}

export function buildRenderSnapshotHistory(input: {
  manifest: unknown;
  manifestSha256: string;
}): RenderSnapshotHistory {
  if (!SHA256_RE.test(input.manifestSha256)) {
    throw new Error('invalid manifestSha256');
  }
  const parsed = ManifestInputSchema.safeParse(input.manifest);
  if (!parsed.success) {
    throw new Error(
      `invalid render snapshot manifest: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'manifest'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  const manifest = parsed.data;
  const buckets = new Map<string, ScriptBucket>();
  const ensureBucket = (script: string): ScriptBucket => {
    let bucket = buckets.get(script);
    if (!bucket) {
      bucket = {
        script,
        families: 0,
        familiesWithSnapshot: 0,
        familiesWithPass: 0,
        snapshots: 0,
        totalBytes: 0,
        statusCounts: emptyStatusCounts(),
        issueCounts: {},
      };
      buckets.set(script, bucket);
    }
    return bucket;
  };

  const summaryStatusCounts = emptyStatusCounts();
  const summaryIssueCounts: Record<string, number> = {};
  const familyStatusCounts = { ready: 0, unavailable: 0 };
  let familiesWithSnapshots = 0;
  let snapshots = 0;
  let snapshotBytes = 0;

  const familyEntries = Object.entries(manifest.families).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  for (const [, family] of familyEntries) {
    familyStatusCounts[family.status] += 1;
    let familyHasSnapshot = false;
    const seenScripts = new Set<string>();
    for (const check of family.checks) {
      if (seenScripts.has(check.script)) {
        throw new Error(`duplicate script ${check.script} in one family`);
      }
      seenScripts.add(check.script);
      const bucket = ensureBucket(check.script);
      bucket.families += 1;
      summaryStatusCounts[check.status] += 1;
      bucket.statusCounts[check.status] += 1;
      if (check.status === 'pass') bucket.familiesWithPass += 1;
      if (check.snapshots.length > 0) {
        familyHasSnapshot = true;
        bucket.familiesWithSnapshot += 1;
        bucket.snapshots += check.snapshots.length;
        snapshots += check.snapshots.length;
      }
      for (const snapshot of check.snapshots) {
        if (typeof snapshot.bytes === 'number') {
          bucket.totalBytes += snapshot.bytes;
          snapshotBytes += snapshot.bytes;
        }
      }
      if (check.status !== 'not_supported') {
        for (const issue of check.issues) {
          bucket.issueCounts[issue] = (bucket.issueCounts[issue] || 0) + 1;
          summaryIssueCounts[issue] = (summaryIssueCounts[issue] || 0) + 1;
        }
      }
    }
    if (familyHasSnapshot) familiesWithSnapshots += 1;
  }

  const scripts = [...buckets.values()]
    .sort((left, right) => left.script.localeCompare(right.script))
    .map((bucket) => ({
      script: bucket.script,
      families: bucket.families,
      familiesWithSnapshot: bucket.familiesWithSnapshot,
      familiesWithPass: bucket.familiesWithPass,
      snapshots: bucket.snapshots,
      totalBytes: bucket.totalBytes,
      statusCounts: bucket.statusCounts,
      issueCounts: sortedRecord(bucket.issueCounts),
    }));
  const scriptClasses = scripts
    .filter((script) => script.familiesWithSnapshot > 0)
    .map((script) => script.script);

  return RenderSnapshotHistoryRecord.parse({
    schemaVersion: 1,
    release: manifest.release,
    datasetSha256: manifest.datasetSha256,
    manifestSha256: input.manifestSha256,
    generatedAt: manifest.generatedAt,
    engine: manifest.engine,
    summary: {
      families: familyEntries.length,
      familiesWithSnapshots,
      snapshots,
      snapshotBytes,
      familyStatusCounts,
      statusCounts: summaryStatusCounts,
      scriptClasses,
      issueCounts: sortedRecord(summaryIssueCounts),
    },
    scripts,
  });
}

export function validateRenderSnapshotHistoryFile(input: {
  fileName: string;
  raw: string;
  parsed: unknown;
  releaseDatasetSha256?: string;
}): string[] {
  const errors: string[] = [];
  const result = RenderSnapshotHistoryRecord.safeParse(input.parsed);
  if (!result.success) {
    errors.push(
      `${RENDER_SNAPSHOT_HISTORY_DIR}/${input.fileName}: schema error: ${result.error.issues
        .map((issue) => issue.message)
        .join('; ')}`,
    );
    return errors;
  }
  const record = result.data;
  if (`${record.release}.json` !== input.fileName) {
    errors.push(
      `${RENDER_SNAPSHOT_HISTORY_DIR}/${input.fileName}: filename does not match release ${record.release}`,
    );
  }
  if (stableStringify(input.parsed) !== input.raw) {
    errors.push(`${RENDER_SNAPSHOT_HISTORY_DIR}/${input.fileName}: not deterministic`);
  }
  if (
    input.releaseDatasetSha256 &&
    record.datasetSha256 !== input.releaseDatasetSha256
  ) {
    errors.push(
      `${RENDER_SNAPSHOT_HISTORY_DIR}/${input.fileName}: datasetSha256 does not match release snapshot ${record.release}`,
    );
  }
  const scriptIds = record.scripts.map((script) => script.script);
  if (scriptIds.some((id, index) => index > 0 && id.localeCompare(scriptIds[index - 1]) <= 0)) {
    errors.push(`${RENDER_SNAPSHOT_HISTORY_DIR}/${input.fileName}: scripts are not sorted`);
  }
  return errors;
}

export async function writeRenderSnapshotHistory(
  record: RenderSnapshotHistory,
): Promise<{ written: boolean; path: string }> {
  const path = join(getDataDir(), RENDER_SNAPSHOT_HISTORY_DIR, `${record.release}.json`);
  const next = stableStringify(record);
  const existing = await readJsonSafe<unknown>(path);
  if (existing !== null) {
    if (stableStringify(existing) === next) return { written: false, path };
    throw new Error(
      `render snapshot history ${record.release} already exists with different content; records are append-only`,
    );
  }
  await writeJson(path, record);
  return { written: true, path };
}

export async function recordRenderSnapshotHistory(args: string[] = []): Promise<void> {
  const index = args.indexOf('--manifest');
  const manifestPath = (index >= 0 ? args[index + 1] : undefined)?.trim();
  if (!manifestPath) {
    throw new Error('render-snapshot:record requires --manifest <manifest.json>');
  }
  let raw: string;
  try {
    raw = await readFile(manifestPath, 'utf8');
  } catch (error) {
    throw new Error(`render-snapshot:record: cannot read manifest ${manifestPath}: ${String(error)}`);
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(raw);
  } catch (error) {
    throw new Error(`render-snapshot:record: invalid JSON in ${manifestPath}: ${String(error)}`);
  }
  const record = buildRenderSnapshotHistory({
    manifest,
    manifestSha256: sha256(raw),
  });
  const releasePath = join(
    getDataDir(),
    'history',
    'releases',
    `${record.release}.json`,
  );
  let releaseRaw: string | null = null;
  try {
    releaseRaw = await readFile(releasePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (releaseRaw !== null) {
    const parsedRelease = HistoryReleaseSnapshotRecord.safeParse(JSON.parse(releaseRaw));
    if (!parsedRelease.success) {
      throw new Error(`render-snapshot:record: invalid release snapshot for ${record.release}`);
    }
    if (parsedRelease.data.datasetSha256 !== record.datasetSha256) {
      throw new Error(
        `render-snapshot:record: datasetSha256 does not match release snapshot ${record.release}`,
      );
    }
  }
  const result = await writeRenderSnapshotHistory(record);
  console.log(
    `render-snapshot:record: ${record.release} (${result.written ? 'written' : 'unchanged'}) — ${record.summary.familiesWithSnapshots}/${record.summary.families} families, ${record.summary.snapshots} snapshot(s), ${record.summary.snapshotBytes} bytes → ${result.path}`,
  );
}
