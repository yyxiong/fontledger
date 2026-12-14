import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  analyzeLicenseClause,
  normalizeLicenseText,
  splitLicenseParagraphs,
  type LicenseClauseAnalysis,
  type LicenseClauseFacts,
} from './license-diff-core.js';
import {
  LICENSE_SNAPSHOT_CLAUSE_MAX_CHARS,
  LICENSE_SNAPSHOT_INDEX_FILE,
  LICENSE_SNAPSHOT_MAX_CLAUSES,
  LICENSE_SNAPSHOT_PARAGRAPHS_FILE,
  LICENSE_SNAPSHOTS_DIR,
  LicenseSnapshotIndexSchema,
  LicenseSnapshotParagraphsSchema,
  LicenseSnapshotSchema,
  type LicenseSnapshotClause,
  type LicenseSnapshotParagraphMap,
  type LicenseSnapshotRecord,
} from './license-snapshot-schema.js';
import { isPublicHttpsUrl } from './public-url.js';
import type { Evidence } from './types.js';
import { getDataDir, readJson, safeFetchText, sha256, stableId, writeJson } from './util.js';

export class LicenseSnapshotError extends Error {
  exitCode = 2;
}

function snapshotError(message: string): never {
  throw new LicenseSnapshotError(message);
}

export interface SnapshotFetchResult {
  text: string;
  finalUrl: string;
  sha256: string;
  fetchedAt: string;
}

export type SnapshotFetchTextFn = (url: string) => Promise<SnapshotFetchResult>;

const defaultFetchText: SnapshotFetchTextFn = async (url) => {
  const result = await safeFetchText(url, { maxBytes: 2_000_000 });
  return {
    text: result.text,
    finalUrl: result.finalUrl,
    sha256: result.sha256,
    fetchedAt: result.fetchedAt,
  };
};

export interface SnapshotBuildMeta {
  source: 'evidence' | 'url' | 'file';
  evidenceId?: string | null;
  sourceUrl?: string | null;
  retrievedAt?: string | null;
  contentHash?: string;
}

export const SNAPSHOT_WORDING_GATE = {
  status: 'pending_legal_review',
  externalExplanatoryCopy: null,
  mode: 'text_change_and_dimensions_only',
} as const;

const MAX_EXCERPT_CHARS = 280;

function clauseScore(text: string, index: number, analysis: LicenseClauseAnalysis): number {
  const facts = analysis.facts;
  let score = 0;
  if (facts.restrictionCount > 0) score += 4;
  if (facts.obligationCount > 0) score += 3;
  if (facts.permissionCount > 0) score += 3;
  if (facts.copyright) score += 4;
  if (facts.reservedFontName) score += 4;
  if (facts.termination) score += 3;
  if (facts.warrantyLiability) score += 2;
  if (facts.redistribution) score += 2;
  if (facts.modification) score += 2;
  if (facts.attribution) score += 1;
  if (facts.commercialUse) score += 1;
  if (facts.embedding) score += 1;
  if (facts.patentTrademark) score += 1;
  if (facts.definitions) score += 1;
  if (index === 0) score += 1;
  if (text.length < 24) score -= 2;
  return score;
}

function excerptText(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_EXCERPT_CHARS) return { text, truncated: false };
  return {
    text: `${text.slice(0, MAX_EXCERPT_CHARS - 1).trimEnd()}…`,
    truncated: true,
  };
}

function buildClause(paragraphIndex: number, paragraph: string): LicenseSnapshotClause {
  const excerpt = excerptText(paragraph);
  const analysis = analyzeLicenseClause(paragraph);
  return {
    anchor: `p-${String(paragraphIndex + 1).padStart(2, '0')}`,
    paragraphIndex,
    text: excerpt.text,
    textHash: sha256(excerpt.text),
    paragraphHash: sha256(paragraph),
    truncated: excerpt.truncated,
    facts: analysis.facts,
    changeTypes: analysis.changeTypes,
    affectedDimensions: analysis.affectedDimensions,
  };
}

export function buildLicenseSnapshot(
  rawText: string,
  meta: SnapshotBuildMeta,
): LicenseSnapshotRecord {
  const normalized = normalizeLicenseText(rawText);
  if (!normalized.trim()) snapshotError('license text is empty');
  const paragraphs = splitLicenseParagraphs(rawText);
  if (paragraphs.length === 0) snapshotError('license text has no paragraphs');

  const contentHash = meta.contentHash ?? sha256(rawText);
  const scored = paragraphs.map((paragraph, index) => {
    const analysis = analyzeLicenseClause(paragraph);
    return {
      index,
      paragraph,
      score: clauseScore(paragraph, index, analysis),
    };
  });
  const mandatory = new Set<number>();
  for (const index of [0, 1]) {
    if (index < scored.length) mandatory.add(index);
  }
  const remaining = scored
    .filter((entry) => !mandatory.has(entry.index))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, Math.max(0, LICENSE_SNAPSHOT_MAX_CLAUSES - mandatory.size));
  const chosen = new Set<number>([...mandatory, ...remaining.map((entry) => entry.index)]);
  const selected = scored
    .filter((entry) => chosen.has(entry.index))
    .sort((a, b) => a.index - b.index)
    .map((entry) => buildClause(entry.index, entry.paragraph));

  return {
    schemaVersion: '1.0',
    tool: 'fontledger-license-snapshots',
    id: stableId('lsnap', [contentHash]),
    source: meta.source,
    evidenceId: meta.evidenceId ?? null,
    sourceUrl: meta.sourceUrl ?? null,
    retrievedAt: meta.retrievedAt ?? null,
    contentHash,
    normalizedHash: sha256(normalized),
    byteLength: Buffer.byteLength(rawText, 'utf8'),
    textStorage: 'excerpt_only',
    clauses: selected,
    wordingGate: SNAPSHOT_WORDING_GATE,
  };
}

function sameFacts(a: LicenseClauseFacts, b: LicenseClauseFacts): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function buildSnapshotParagraphs(
  snapshot: LicenseSnapshotRecord,
  rawText: string,
): LicenseSnapshotParagraphMap {
  const paragraphs = splitLicenseParagraphs(rawText);
  const entries: LicenseSnapshotParagraphMap = {};
  for (const clause of snapshot.clauses) {
    if (!clause.truncated) continue;
    const full = paragraphs[clause.paragraphIndex];
    if (typeof full !== 'string') {
      snapshotError(`clause ${clause.anchor}: paragraphIndex ${clause.paragraphIndex} not found in source text`);
    }
    entries[`${snapshot.contentHash}:${clause.anchor}`] = full;
  }
  return entries;
}

export interface ValidateSnapshotOptions {
  evidenceIds?: Set<string>;
  evidenceHashes?: Set<string>;
  evidenceById?: Map<string, { contentHash?: string | null; sourceUrl?: string | null }>;
  paragraphs?: LicenseSnapshotParagraphMap;
}

export function validateLicenseSnapshot(
  value: unknown,
  options: ValidateSnapshotOptions = {},
): string[] {
  const issues: string[] = [];
  const parsed = LicenseSnapshotSchema.safeParse(value);
  if (!parsed.success) {
    return parsed.error.issues.map((issue) => `schema: ${issue.path.join('.') || '(root)'}: ${issue.message}`);
  }
  const snapshot = parsed.data;
  if (snapshot.id !== stableId('lsnap', [snapshot.contentHash])) {
    issues.push(`id ${snapshot.id} does not match contentHash ${snapshot.contentHash}`);
  }
  if (!isPublicHttpsUrl(snapshot.sourceUrl)) {
    issues.push('sourceUrl must be a public https URL');
  }
  if (snapshot.source === 'evidence') {
    if (!snapshot.evidenceId) issues.push('evidence source requires evidenceId');
    if (snapshot.source === 'evidence' && snapshot.evidenceId && options.evidenceIds) {
      if (!options.evidenceIds.has(snapshot.evidenceId)) {
        issues.push(`unknown evidenceId ${snapshot.evidenceId}`);
      }
    }
    if (snapshot.evidenceId && options.evidenceById) {
      const evidence = options.evidenceById.get(snapshot.evidenceId);
      if (evidence && evidence.contentHash !== snapshot.contentHash) {
        issues.push(`evidenceId ${snapshot.evidenceId} contentHash does not match snapshot`);
      }
      if (evidence && evidence.sourceUrl && evidence.sourceUrl !== snapshot.sourceUrl) {
        issues.push(`evidenceId ${snapshot.evidenceId} sourceUrl does not match snapshot`);
      }
    }
  }
  if (options.evidenceHashes && !options.evidenceHashes.has(snapshot.contentHash)) {
    issues.push(`contentHash ${snapshot.contentHash} has no matching evidence record`);
  }

  const anchors = new Set<string>();
  const paragraphIndexes = new Set<number>();
  let lastIndex = -1;
  for (const clause of snapshot.clauses) {
    const label = `clause ${clause.anchor}`;
    if (anchors.has(clause.anchor)) issues.push(`${label}: duplicate anchor`);
    anchors.add(clause.anchor);
    if (paragraphIndexes.has(clause.paragraphIndex)) issues.push(`${label}: duplicate paragraphIndex`);
    paragraphIndexes.add(clause.paragraphIndex);
    if (clause.paragraphIndex <= lastIndex) {
      issues.push(`${label}: clauses must be sorted by paragraphIndex`);
    }
    lastIndex = clause.paragraphIndex;
    const expectedAnchor = `p-${String(clause.paragraphIndex + 1).padStart(2, '0')}`;
    if (clause.anchor !== expectedAnchor) {
      issues.push(`${label}: anchor should be ${expectedAnchor}`);
    }
    if (clause.text.length > LICENSE_SNAPSHOT_CLAUSE_MAX_CHARS) {
      issues.push(`${label}: excerpt exceeds ${LICENSE_SNAPSHOT_CLAUSE_MAX_CHARS} chars`);
    }
    if (clause.text.length > MAX_EXCERPT_CHARS) {
      issues.push(`${label}: excerpt exceeds ${MAX_EXCERPT_CHARS} chars`);
    }
    if (clause.textHash !== sha256(clause.text)) {
      issues.push(`${label}: textHash does not match excerpt text`);
    }
    if (clause.truncated) {
      if (!clause.text.endsWith('…')) {
        issues.push(`${label}: truncated excerpt must end with an ellipsis`);
      }
      const full = options.paragraphs?.[`${snapshot.contentHash}:${clause.anchor}`];
      if (!full) {
        issues.push(`${label}: truncated clause requires full paragraph in sidecar`);
      } else {
        const expectedExcerpt = excerptText(full);
        if (!expectedExcerpt.truncated || expectedExcerpt.text !== clause.text) {
          issues.push(`${label}: excerpt does not match sidecar paragraph`);
        }
        if (clause.paragraphHash !== sha256(full)) {
          issues.push(`${label}: paragraphHash does not match sidecar paragraph`);
        }
        const analysis = analyzeLicenseClause(full);
        if (!sameFacts(clause.facts, analysis.facts)) {
          issues.push(`${label}: facts do not match sidecar paragraph analysis`);
        }
        if (!sameStrings(clause.changeTypes, analysis.changeTypes)) {
          issues.push(`${label}: changeTypes do not match sidecar paragraph analysis`);
        }
        if (!sameStrings(clause.affectedDimensions, analysis.affectedDimensions)) {
          issues.push(`${label}: affectedDimensions do not match sidecar paragraph analysis`);
        }
      }
    } else {
      if (clause.paragraphHash !== sha256(clause.text)) {
        issues.push(`${label}: paragraphHash does not match excerpt text`);
      }
      const analysis = analyzeLicenseClause(clause.text);
      if (!sameFacts(clause.facts, analysis.facts)) {
        issues.push(`${label}: facts do not match excerpt text`);
      }
      if (!sameStrings(clause.changeTypes, analysis.changeTypes)) {
        issues.push(`${label}: changeTypes do not match excerpt text analysis`);
      }
      if (!sameStrings(clause.affectedDimensions, analysis.affectedDimensions)) {
        issues.push(`${label}: affectedDimensions do not match excerpt text analysis`);
      }
    }
  }
  return issues;
}

export function snapshotIndexPath(dataDir = getDataDir()): string {
  return join(dataDir, LICENSE_SNAPSHOTS_DIR, LICENSE_SNAPSHOT_INDEX_FILE);
}

export function snapshotParagraphsPath(dataDir = getDataDir()): string {
  return join(dataDir, LICENSE_SNAPSHOTS_DIR, LICENSE_SNAPSHOT_PARAGRAPHS_FILE);
}

export async function loadSnapshotParagraphs(
  dataDir = getDataDir(),
): Promise<LicenseSnapshotParagraphMap> {
  let raw: string;
  try {
    raw = await readFile(snapshotParagraphsPath(dataDir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    snapshotError(`license snapshot paragraph sidecar is invalid JSON: ${String(error)}`);
  }
  const result = LicenseSnapshotParagraphsSchema.safeParse(parsed);
  if (!result.success) {
    snapshotError(
      `license snapshot paragraph sidecar schema error: ${result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  return result.data.paragraphs;
}

export async function saveSnapshotParagraphs(
  paragraphs: LicenseSnapshotParagraphMap,
  dataDir = getDataDir(),
): Promise<void> {
  const sorted = Object.fromEntries(
    Object.entries(paragraphs).sort(([a], [b]) => a.localeCompare(b)),
  );
  const result = LicenseSnapshotParagraphsSchema.safeParse({
    schemaVersion: '1.0',
    tool: 'fontledger-license-snapshot-paragraphs',
    paragraphs: sorted,
  });
  if (!result.success) {
    snapshotError(
      `refusing to write invalid paragraph sidecar: ${result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  await writeJson(snapshotParagraphsPath(dataDir), result.data);
}

export async function loadLicenseSnapshots(dataDir = getDataDir()): Promise<LicenseSnapshotRecord[]> {
  let raw: string;
  try {
    raw = await readFile(snapshotIndexPath(dataDir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    snapshotError(`license snapshot index is invalid JSON: ${String(error)}`);
  }
  const result = LicenseSnapshotIndexSchema.safeParse(parsed);
  if (!result.success) {
    snapshotError(
      `license snapshot index schema error: ${result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  return result.data;
}

export async function saveLicenseSnapshots(
  snapshots: LicenseSnapshotRecord[],
  dataDir = getDataDir(),
): Promise<void> {
  const sorted = snapshots.slice().sort((a, b) => a.id.localeCompare(b.id));
  const result = LicenseSnapshotIndexSchema.safeParse(sorted);
  if (!result.success) {
    snapshotError(
      `refusing to write invalid snapshot index: ${result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  await writeJson(snapshotIndexPath(dataDir), sorted);
}

export async function upsertLicenseSnapshot(
  snapshot: LicenseSnapshotRecord,
  dataDir = getDataDir(),
  paragraphs?: LicenseSnapshotParagraphMap,
): Promise<{ added: boolean }> {
  const snapshots = await loadLicenseSnapshots(dataDir);
  const index = snapshots.findIndex((item) => item.id === snapshot.id);
  const added = index < 0;
  if (added) snapshots.push(snapshot);
  else snapshots[index] = snapshot;
  await saveLicenseSnapshots(snapshots, dataDir);
  if (paragraphs !== undefined) {
    const existing = await loadSnapshotParagraphs(dataDir);
    const prefix = `${snapshot.contentHash}:`;
    for (const key of Object.keys(existing)) {
      if (key.startsWith(prefix)) delete existing[key];
    }
    Object.assign(existing, paragraphs);
    await saveSnapshotParagraphs(existing, dataDir);
  }
  return { added };
}

export async function captureSnapshotForEvidence(
  evidenceId: string,
  options: { dataDir?: string; fetchText?: SnapshotFetchTextFn } = {},
): Promise<{ snapshot: LicenseSnapshotRecord; added: boolean }> {
  const dataDir = options.dataDir ?? getDataDir();
  const fetchText = options.fetchText ?? defaultFetchText;
  if (!/^ev_[A-Za-z0-9]+$/.test(evidenceId)) snapshotError(`invalid evidence id: ${evidenceId}`);
  let evidence: Evidence;
  try {
    evidence = await readJson<Evidence>(join(dataDir, 'evidence', `${evidenceId}.json`));
  } catch {
    snapshotError(`evidence not found: ${evidenceId}`);
  }
  if (!isPublicHttpsUrl(evidence.sourceUrl)) {
    snapshotError(`evidence ${evidenceId} has no public https sourceUrl`);
  }
  const fetched = await fetchText(evidence.sourceUrl);
  if (fetched.sha256 !== evidence.contentHash) {
    snapshotError(
      `evidence ${evidenceId} content hash changed (${evidence.contentHash.slice(0, 12)} → ${fetched.sha256.slice(0, 12)}); refusing to snapshot`,
    );
  }
  const snapshot = buildLicenseSnapshot(fetched.text, {
    source: 'evidence',
    evidenceId,
    sourceUrl: evidence.sourceUrl,
    retrievedAt: evidence.retrievedAt ?? fetched.fetchedAt,
    contentHash: fetched.sha256,
  });
  const paragraphs = buildSnapshotParagraphs(snapshot, fetched.text);
  const { added } = await upsertLicenseSnapshot(snapshot, dataDir, paragraphs);
  return { snapshot, added };
}

async function listEvidenceIds(dataDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(join(dataDir, 'evidence'), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name.replace(/\.json$/, ''))
    .sort();
}

export interface BulkCaptureResult {
  captured: number;
  skipped: number;
  failed: Array<{ evidenceId: string; error: string }>;
  snapshots: LicenseSnapshotRecord[];
}

export async function captureEvidenceSnapshots(options: {
  evidenceIds?: string[];
  all?: boolean;
  force?: boolean;
  concurrency?: number;
  dataDir?: string;
  fetchText?: SnapshotFetchTextFn;
}): Promise<BulkCaptureResult> {
  const dataDir = options.dataDir ?? getDataDir();
  const fetchText = options.fetchText ?? defaultFetchText;
  const evidenceIds = options.all
    ? await listEvidenceIds(dataDir)
    : [...new Set(options.evidenceIds ?? [])];
  if (evidenceIds.length === 0) snapshotError('capture requires --evidence <id> or --all');

  const existing = await loadLicenseSnapshots(dataDir);
  const byHash = new Map(existing.map((item) => [item.contentHash, item]));
  const collected = new Map(existing.map((item) => [item.id, item]));
  const concurrency = Math.max(1, Math.min(32, options.concurrency ?? 8));
  const pending = evidenceIds.slice();
  const result: BulkCaptureResult = { captured: 0, skipped: 0, failed: [], snapshots: [] };
  const capturedParagraphs: LicenseSnapshotParagraphMap = {};
  const refreshedHashes = new Set<string>();

  const worker = async (): Promise<void> => {
    for (;;) {
      const evidenceId = pending.shift();
      if (!evidenceId) return;
      try {
        if (!/^ev_[A-Za-z0-9]+$/.test(evidenceId)) snapshotError(`invalid evidence id: ${evidenceId}`);
        let evidence: Evidence;
        try {
          evidence = await readJson<Evidence>(join(dataDir, 'evidence', `${evidenceId}.json`));
        } catch {
          snapshotError(`evidence not found: ${evidenceId}`);
        }
        if (!options.force && byHash.has(evidence.contentHash)) {
          result.skipped += 1;
          result.snapshots.push(byHash.get(evidence.contentHash)!);
          continue;
        }
        if (!isPublicHttpsUrl(evidence.sourceUrl)) {
          snapshotError(`evidence ${evidenceId} has no public https sourceUrl`);
        }
        const fetched = await fetchText(evidence.sourceUrl);
        if (fetched.sha256 !== evidence.contentHash) {
          snapshotError(
            `evidence ${evidenceId} content hash changed (${evidence.contentHash.slice(0, 12)} → ${fetched.sha256.slice(0, 12)}); refusing to snapshot`,
          );
        }
        const snapshot = buildLicenseSnapshot(fetched.text, {
          source: 'evidence',
          evidenceId,
          sourceUrl: evidence.sourceUrl,
          retrievedAt: evidence.retrievedAt ?? fetched.fetchedAt,
          contentHash: fetched.sha256,
        });
        Object.assign(capturedParagraphs, buildSnapshotParagraphs(snapshot, fetched.text));
        refreshedHashes.add(snapshot.contentHash);
        collected.set(snapshot.id, snapshot);
        byHash.set(snapshot.contentHash, snapshot);
        result.captured += 1;
        result.snapshots.push(snapshot);
      } catch (error) {
        result.failed.push({
          evidenceId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  await saveLicenseSnapshots([...collected.values()], dataDir);
  const paragraphs = await loadSnapshotParagraphs(dataDir);
  for (const key of Object.keys(paragraphs)) {
    const hash = key.slice(0, 64);
    if (refreshedHashes.has(hash)) delete paragraphs[key];
  }
  Object.assign(paragraphs, capturedParagraphs);
  await saveSnapshotParagraphs(paragraphs, dataDir);
  return result;
}

function flagValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function flagValues(args: string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name && args[index + 1]) {
      values.push(...args[index + 1].split(',').filter(Boolean));
      index += 1;
    }
  }
  return values;
}

export async function licenseSnapshotCommand(args: string[]): Promise<number> {
  const [subcommand, ...rest] = args;
  if (subcommand === 'capture') {
    const evidenceIds = flagValues(rest, '--evidence');
    const all = rest.includes('--all');
    if (evidenceIds.length === 0 && !all) {
      console.error(
        'usage: license-snapshot capture (--evidence <id>[,<id>] | --all) [--force] [--concurrency N]',
      );
      return 2;
    }
    const concurrencyRaw = flagValue(rest, '--concurrency');
    const concurrency = concurrencyRaw ? Number(concurrencyRaw) : undefined;
    const result = await captureEvidenceSnapshots({
      evidenceIds,
      all,
      force: rest.includes('--force'),
      concurrency: Number.isFinite(concurrency) ? concurrency : undefined,
    });
    console.log(
      `license-snapshot capture: ${result.captured} captured, ${result.skipped} skipped, ${result.failed.length} failed`,
    );
    for (const failure of result.failed) {
      console.error(`  FAIL ${failure.evidenceId}: ${failure.error}`);
    }
    return result.failed.length === 0 ? 0 : 1;
  }
  if (subcommand === 'verify') {
    const snapshots = await loadLicenseSnapshots();
    let paragraphs: LicenseSnapshotParagraphMap;
    try {
      paragraphs = await loadSnapshotParagraphs();
    } catch (error) {
      console.error(
        `license-snapshot verify: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 1;
    }
    const issues: string[] = [];
    let evidenceIds: Set<string> | undefined;
    let evidenceHashes: Set<string> | undefined;
    let evidenceById: Map<string, { contentHash?: string | null; sourceUrl?: string | null }> | undefined;
    try {
      const entries = await readdir(join(getDataDir(), 'evidence'), { withFileTypes: true });
      evidenceIds = new Set();
      evidenceHashes = new Set();
      evidenceById = new Map();
      for (const entry of entries.filter((item) => item.isFile() && item.name.endsWith('.json'))) {
        let evidence: Evidence;
        try {
          evidence = await readJson<Evidence>(join(getDataDir(), 'evidence', entry.name));
        } catch (error) {
          issues.push(`evidence/${entry.name}: invalid JSON (${String(error)})`);
          continue;
        }
        if (
          !evidence ||
          typeof evidence.id !== 'string' ||
          typeof evidence.contentHash !== 'string' ||
          typeof evidence.sourceUrl !== 'string'
        ) {
          issues.push(`evidence/${entry.name}: malformed evidence record`);
          continue;
        }
        evidenceIds.add(evidence.id);
        evidenceHashes.add(evidence.contentHash);
        evidenceById.set(evidence.id, {
          contentHash: evidence.contentHash,
          sourceUrl: evidence.sourceUrl,
        });
      }
    } catch (error) {
      issues.push(
        `evidence directory unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const seen = new Set<string>();
    for (const snapshot of snapshots) {
      if (seen.has(snapshot.id)) issues.push(`${snapshot.id}: duplicate id`);
      seen.add(snapshot.id);
      for (const issue of validateLicenseSnapshot(snapshot, {
        evidenceIds,
        evidenceHashes,
        evidenceById,
        paragraphs,
      })) {
        issues.push(`${snapshot.id}: ${issue}`);
      }
    }
    for (const issue of issues) console.error(`license-snapshot verify: ${issue}`);
    console.log(
      `license-snapshot verify: ${snapshots.length} snapshots, ${issues.length} issue(s)`,
    );
    return issues.length === 0 ? 0 : 1;
  }
  console.error(
    'usage: license-snapshot <capture|verify> ...\n' +
      '  capture (--evidence <id>[,<id>] | --all) [--force] [--concurrency N]\n' +
      '  verify',
  );
  return 2;
}
