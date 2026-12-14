import { join } from 'node:path';
import type { z } from 'zod';
import { readdir, unlink } from 'node:fs/promises';
import { candidateFamilyId, candidateVersionId } from './identity.js';
import { isPublicHttpsUrl } from './public-url.js';
import { ReviewEventRecord, type ConflictChangeRecord, type DriftEventRecord, type PendingChangeRecord, type ReleaseWatchRecord } from './schema.js';
import type {
  Candidate,
  Correction,
  Evidence,
  Family,
  ReviewEvent,
  Version,
} from './types.js';
import { getDataDir, readJsonSafe, stableId, writeJson } from './util.js';

export const REVIEW_HISTORY_DIR = 'history/reviews';

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

export function redactPii(value: string): string {
  return value.replace(EMAIL_RE, '[redacted-email]');
}

export function containsPii(value: unknown): boolean {
  if (typeof value === 'string') {
    EMAIL_RE.lastIndex = 0;
    return EMAIL_RE.test(value);
  }
  if (Array.isArray(value)) return value.some(containsPii);
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(containsPii);
  }
  return false;
}

export function isPublicReviewUrl(value: unknown): value is string {
  return isPublicHttpsUrl(value);
}

export function extractIssueUrl(text: string | null | undefined): string | null {
  if (!text) return null;
  const match = text.match(/https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/\d+/);
  if (!match) return null;
  return isPublicReviewUrl(match[0]) ? match[0] : null;
}

function safeUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return isPublicReviewUrl(trimmed) ? trimmed : null;
}

function clip(value: string, max = 500): string {
  const cleaned = redactPii(value.replace(/\s+/g, ' ').trim());
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function reviewerValue(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || containsPii(trimmed)) return null;
  return clip(trimmed, 120);
}

function eventDate(value: string | null | undefined, fallback: string): string {
  if (value && Number.isFinite(Date.parse(value))) return value;
  return fallback;
}

function uniqueSorted(values: Iterable<string> | undefined): string[] {
  return [...new Set(values ?? [])].filter(Boolean).sort();
}

export function sanitizeReviewEvent(event: ReviewEvent): ReviewEvent {
  const base: ReviewEvent = {
    id: event.id,
    familyId: event.familyId || null,
    versionId: event.versionId || null,
    date: eventDate(event.date, new Date(0).toISOString()),
    source: event.source,
    kind: event.kind,
    summary: clip(event.summary),
    status: event.status,
    evidenceIds: uniqueSorted(event.evidenceIds),
    issueUrl: safeUrl(event.issueUrl),
    pullRequestUrl: safeUrl(event.pullRequestUrl),
    reviewer: reviewerValue(event.reviewer),
    reason: event.reason ? clip(event.reason) : null,
    ...(event.origin ? { origin: event.origin } : {}),
  };
  return base;
}

type ConflictChange = z.infer<typeof ConflictChangeRecord>;
type PendingChange = z.infer<typeof PendingChangeRecord>;
type DriftEvent = z.infer<typeof DriftEventRecord>;
type ReleaseWatch = z.infer<typeof ReleaseWatchRecord>;

export interface ReviewHistoryInput {
  families: Family[];
  versions: Version[];
  candidates?: Candidate[];
  evidence?: Evidence[];
  corrections?: Correction[];
  conflicts?: ConflictChange[];
  pending?: PendingChange[];
  driftEvents?: DriftEvent[];
  releases?: ReleaseWatch[];
}

interface SourceMapping {
  familyId: string;
  versionId: string | null;
  evidenceIds: string[];
}

export function buildSourceMappings(input: ReviewHistoryInput): Map<string, SourceMapping> {
  const versions = input.versions ?? [];
  const evidence = input.evidence ?? [];
  const candidates = (input.candidates ?? []).filter(
    (item) => (item.status ?? 'confirmed') === 'confirmed',
  );
  const versionById = new Map(versions.map((item) => [item.id, item]));
  const evidenceById = new Map(evidence.map((item) => [item.id, item]));
  const bySource = new Map<string, SourceMapping>();

  const merge = (sourceId: string, familyId: string, versionId: string | null, evidenceIds: string[]) => {
    if (!sourceId || !familyId) return;
    const current = bySource.get(sourceId);
    if (!current) {
      bySource.set(sourceId, {
        familyId,
        versionId: versionId ?? null,
        evidenceIds: uniqueSorted(evidenceIds),
      });
      return;
    }
    const preferVersion =
      current.versionId && versionId && current.versionId !== versionId
        ? [current.versionId, versionId].sort()[0]
        : current.versionId ?? versionId ?? null;
    bySource.set(sourceId, {
      familyId: current.familyId,
      versionId: preferVersion,
      evidenceIds: uniqueSorted([...current.evidenceIds, ...evidenceIds]),
    });
  };

  for (const candidate of candidates) {
    const familyId = candidateFamilyId(candidate);
    const versionId = candidateVersionId(candidate);
    const version = versionById.get(versionId);
    const candidateEvidence = candidate.evidenceIds?.length
      ? candidate.evidenceIds
      : evidence.filter((item) => item.sourceId === candidate.sourceId).map((item) => item.id);
    merge(
      candidate.sourceId,
      version?.fontFamilyId ?? familyId,
      version ? version.id : null,
      candidateEvidence,
    );
  }
  for (const item of evidence) {
    const versionIds = item.fontVersionIds ?? [];
    if (versionIds.length === 0) continue;
    const versionId = [...versionIds].sort()[0];
    const version = versionById.get(versionId);
    if (!version) continue;
    merge(item.sourceId, version.fontFamilyId, version.id, [item.id]);
  }
  return bySource;
}

function eventId(parts: unknown[]): string {
  return stableId('rev', parts);
}

export function buildReviewEvents(input: ReviewHistoryInput): ReviewEvent[] {
  const families = input.families ?? [];
  const versions = input.versions ?? [];
  const evidence = input.evidence ?? [];
  const corrections = input.corrections ?? [];
  const conflicts = input.conflicts ?? [];
  const pending = input.pending ?? [];
  const driftEvents = input.driftEvents ?? [];
  const releases = input.releases ?? [];
  const familyIds = new Set(families.map((item) => item.id));
  const versionById = new Map(versions.map((item) => [item.id, item]));
  const evidenceById = new Map(evidence.map((item) => [item.id, item]));
  const mappings = buildSourceMappings(input);
  const familyFallbackDate = new Map(families.map((item) => [item.id, item.createdAt]));
  const events = new Map<string, ReviewEvent>();

  const add = (event: ReviewEvent) => {
    const clean = sanitizeReviewEvent({ ...event, origin: 'generated' });
    events.set(clean.id, clean);
  };

  for (const version of versions) {
    if (!familyIds.has(version.fontFamilyId)) continue;
    const date = eventDate(version.commitDate || version.createdAt, version.createdAt);
    const versionTag = version.version ? `v${version.version}` : 'unversioned';
    const anchor = version.repositoryCommit ? ` (${version.repositoryCommit.slice(0, 12)})` : '';
    add({
      id: eventId(['version', version.id]),
      familyId: version.fontFamilyId,
      versionId: version.id,
      date,
      source: 'upstream',
      kind: 'version_record',
      summary: `Upstream version ${versionTag} recorded${anchor}`,
      status: 'accepted',
      evidenceIds: version.evidenceIds ?? [],
      issueUrl: null,
      pullRequestUrl: null,
      reviewer: null,
      reason: null,
    });
  }

  for (const conflict of conflicts) {
    if (!familyIds.has(conflict.familyId)) continue;
    const version = versionById.get(conflict.versionId);
    const date = eventDate(version?.commitDate || version?.createdAt, familyFallbackDate.get(conflict.familyId) ?? new Date(0).toISOString());
    add({
      id: eventId(['conflict', conflict.versionId, conflict.sourceId, conflict.type]),
      familyId: conflict.familyId,
      versionId: conflict.versionId,
      date,
      source: 'upstream',
      kind: 'conflict',
      summary: `Unresolved license conflict: ${conflict.type} — ${conflict.note}`,
      status: 'pending',
      evidenceIds: conflict.evidenceIds,
      issueUrl: extractIssueUrl(conflict.note),
      pullRequestUrl: null,
      reviewer: null,
      reason: null,
    });
  }

  for (const row of pending) {
    const mapping = mappings.get(row.sourceId);
    if (!mapping || !familyIds.has(mapping.familyId)) continue;
    const detail = row.needsPin
      ? `no pinned commit (latest ${row.latest ? row.latest.slice(0, 12) : 'unknown'})`
      : `pinned ${row.pinned ? row.pinned.slice(0, 12) : 'unknown'} → latest ${row.latest ? row.latest.slice(0, 12) : 'unknown'}`;
    add({
      id: eventId(['pending_change', row.sourceId, row.pinned, row.latest]),
      familyId: mapping.familyId,
      versionId: mapping.versionId,
      date: eventDate(row.detectedAt, new Date(0).toISOString()),
      source: 'upstream',
      kind: 'pending_change',
      summary: `Upstream source change pending review: ${row.sourceId} (${detail})`,
      status: 'pending',
      evidenceIds: mapping.evidenceIds,
      issueUrl: null,
      pullRequestUrl: null,
      reviewer: null,
      reason: null,
    });
  }

  for (const row of driftEvents) {
    const mapping = mappings.get(row.sourceId);
    if (!mapping || !familyIds.has(mapping.familyId)) continue;
    const label = row.kind === 'commit' ? 'commit drift' : 'license hash drift';
    if (row.resolvedAt) {
      if (mapping.evidenceIds.length === 0) continue;
      add({
        id: eventId(['drift', row.sourceId, row.kind, row.firstDetectedAt, row.resolvedAt]),
        familyId: mapping.familyId,
        versionId: mapping.versionId,
        date: eventDate(row.resolvedAt, row.firstDetectedAt),
        source: 'upstream',
        kind: 'drift',
        summary: `Upstream ${label} resolved for ${row.sourceId}`,
        status: 'accepted',
        evidenceIds: mapping.evidenceIds,
        issueUrl: null,
        pullRequestUrl: null,
        reviewer: null,
        reason: row.detail ? redactPii(row.detail) : null,
      });
    } else {
      add({
        id: eventId(['drift', row.sourceId, row.kind, row.firstDetectedAt]),
        familyId: mapping.familyId,
        versionId: mapping.versionId,
        date: eventDate(row.firstDetectedAt, new Date(0).toISOString()),
        source: 'upstream',
        kind: 'drift',
        summary: `Upstream ${label} detected for ${row.sourceId} (pending review)`,
        status: 'pending',
        evidenceIds: mapping.evidenceIds,
        issueUrl: null,
        pullRequestUrl: null,
        reviewer: null,
        reason: row.detail ? redactPii(row.detail) : null,
      });
    }
  }

  for (const row of releases) {
    if (!row.newRelease || !row.latestTag) continue;
    const mapping = mappings.get(row.sourceId);
    if (!mapping || !familyIds.has(mapping.familyId)) continue;
    if (mapping.evidenceIds.length === 0) continue;
    const from = row.lastSeenTag ?? 'previous tag';
    add({
      id: eventId(['release', row.sourceId, row.latestTag, row.checkedAt]),
      familyId: mapping.familyId,
      versionId: mapping.versionId,
      date: eventDate(row.checkedAt, new Date(0).toISOString()),
      source: 'upstream',
      kind: 'release',
      summary: `Upstream release detected: ${from} → ${row.latestTag} (${row.repo})`,
      status: 'pending',
      evidenceIds: mapping.evidenceIds,
      issueUrl: null,
      pullRequestUrl: null,
      reviewer: null,
      reason: null,
    });
  }

  for (const correction of corrections) {
    if (correction.status !== 'applied') continue;
    if (!familyIds.has(correction.familyId)) continue;
    add({
      id: eventId(['correction', correction.id]),
      familyId: correction.familyId,
      versionId: correction.versionId,
      date: eventDate(correction.appliedAt || correction.submittedAt, correction.submittedAt),
      source: 'community',
      kind: 'correction',
      summary: `Community correction #${correction.issueNumber} applied (${correction.correctionType})`,
      status: 'accepted',
      evidenceIds: [correction.evidenceId],
      issueUrl: safeUrl(correction.issueUrl),
      pullRequestUrl: null,
      reviewer: null,
      reason: correction.conflictAdded ? 'Added new evidence and recorded a license conflict for review.' : null,
    });
  }

  return [...events.values()].sort(
    (a, b) =>
      b.date.localeCompare(a.date) ||
      a.familyId?.localeCompare(b.familyId ?? '') ||
      a.id.localeCompare(b.id),
  );
}

export function buildCorrectionOutcomeEvent(input: {
  status: 'rejected' | 'manual_review' | 'duplicate';
  issueNumber: number;
  issueUrl: string;
  familyId?: string | null;
  versionId?: string | null;
  submittedAt?: string | null;
  reason?: string | null;
}): ReviewEvent | null {
  if (!input.issueNumber || input.issueNumber < 1) return null;
  const status = input.status === 'manual_review' ? 'pending' : 'rejected';
  const label =
    input.status === 'manual_review'
      ? 'requires manual review'
      : input.status === 'duplicate'
        ? 'closed as duplicate'
        : 'rejected';
  return sanitizeReviewEvent({
    id: eventId(['correction-outcome', input.issueNumber, input.status]),
    familyId: input.familyId || null,
    versionId: input.versionId || null,
    date: eventDate(input.submittedAt, new Date(0).toISOString()),
    source: 'community',
    kind: 'correction',
    summary: `Community correction #${input.issueNumber} ${label}`,
    status,
    evidenceIds: [],
    issueUrl: safeUrl(input.issueUrl),
    pullRequestUrl: null,
    reviewer: null,
    reason: input.reason ? clip(input.reason) : 'No public reason recorded.',
    origin: 'recorded',
  });
}

export async function recordReviewEvent(event: ReviewEvent | null): Promise<void> {
  if (!event) return;
  const clean = sanitizeReviewEvent({ ...event, origin: 'recorded' });
  await writeJson(join(getDataDir(), REVIEW_HISTORY_DIR, `${clean.id}.json`), clean);
}

export function isRecordedReviewEvent(event: ReviewEvent): boolean {
  if (event.origin === 'recorded') return true;
  if (event.origin === 'generated') return false;
  return (
    event.source === 'community' &&
    event.kind === 'correction' &&
    /^Community correction #\d+ (?:requires manual review|closed as duplicate|rejected)$/.test(event.summary)
  );
}

export async function reconcileReviewHistory(generated: ReviewEvent[]): Promise<void> {
  const dir = join(getDataDir(), REVIEW_HISTORY_DIR);
  const generatedIds = new Set(generated.map((event) => event.id));
  for (const event of generated) {
    await writeJson(join(dir, `${event.id}.json`), event);
  }
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(dir, name);
    const parsed = await readJsonSafe<unknown>(path);
    if (parsed === null) continue;
    const result = ReviewEventRecord.safeParse(parsed);
    if (!result.success) continue;
    const event = result.data as ReviewEvent;
    if (isRecordedReviewEvent(event)) continue;
    if (name === `${event.id}.json` && generatedIds.has(event.id)) continue;
    await unlink(path);
  }
}

export async function listReviewEvents(): Promise<ReviewEvent[]> {
  const dir = join(getDataDir(), REVIEW_HISTORY_DIR);
  let entries: string[] = [];
  try {
    entries = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const events: ReviewEvent[] = [];
  for (const name of entries) {
    const parsed = await readJsonSafe<ReviewEvent>(join(dir, name));
    if (parsed) events.push(parsed);
  }
  return events;
}

export interface ReviewEventRefs {
  familyIds?: Set<string>;
  versionIds?: Set<string>;
  evidenceIds?: Set<string>;
}

export function validateReviewEvent(event: unknown, refs: ReviewEventRefs = {}): string[] {
  const errors: string[] = [];
  const result = ReviewEventRecord.safeParse(event);
  if (!result.success) {
    errors.push(`schema error: ${result.error.issues.map((issue) => issue.message).join('; ')}`);
    return errors;
  }
  const row = result.data as ReviewEvent;
  if (!Number.isFinite(Date.parse(row.date))) errors.push('date must be an ISO timestamp');
  if (containsPii(row)) errors.push('contains personal information (email-like value)');
  if (row.familyId && refs.familyIds && !refs.familyIds.has(row.familyId)) {
    errors.push(`unknown familyId ${row.familyId}`);
  }
  if (row.versionId && refs.versionIds && !refs.versionIds.has(row.versionId)) {
    errors.push(`unknown versionId ${row.versionId}`);
  }
  for (const id of row.evidenceIds) {
    if (refs.evidenceIds && !refs.evidenceIds.has(id)) errors.push(`unknown evidenceId ${id}`);
  }
  if (row.issueUrl && !isPublicReviewUrl(row.issueUrl)) errors.push('issueUrl is not a public https URL');
  if (row.pullRequestUrl && !isPublicReviewUrl(row.pullRequestUrl)) {
    errors.push('pullRequestUrl is not a public https URL');
  }
  if (row.status === 'accepted' && row.evidenceIds.length === 0 && !row.issueUrl && !row.pullRequestUrl) {
    errors.push('accepted event must trace to evidence, an issue or a pull request');
  }
  if (row.status === 'rejected' && !row.reason) {
    errors.push('rejected event must include a public reason');
  }
  return errors;
}
