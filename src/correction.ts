import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadCollection } from './commands.js';
import { candidateFamilyId, candidateVersionId } from './identity.js';
import type {
  Candidate,
  Conflict,
  Correction,
  Evidence,
  Family,
  Version,
} from './types.js';
import { getDataDir, readJson, safeFetchText, sha256, writeJson } from './util.js';
import { buildCorrectionOutcomeEvent, recordReviewEvent } from './review-history.js';

export type CorrectionType = 'evidence_link' | 'license_text' | 'metadata' | 'usage_rule';
export type CorrectionStatus = 'applied' | 'duplicate' | 'rejected' | 'manual_review';

export interface CorrectionIssue {
  number: number;
  url: string;
  title: string;
  body: string;
  author: string;
  createdAt: string;
}

export interface ParsedCorrection {
  issueNumber: number;
  issueUrl: string;
  title: string;
  submittedBy: string;
  submittedAt: string;
  correctionType: CorrectionType;
  familyId: string;
  versionId: string | null;
  currentEvidenceUrl: string | null;
  sourceUrl: string | null;
  expectedSha256: string | null;
  conflictType: Conflict['type'] | null;
  conflictNote: string | null;
  expectedText: string | null;
}

export interface CorrectionResult {
  status: CorrectionStatus;
  issueNumber: number;
  issueUrl: string;
  familyId?: string;
  familyName?: string;
  versionId?: string | null;
  candidateId?: string;
  evidenceId?: string;
  contentHash?: string;
  conflictAdded?: boolean;
  conflict?: Conflict | null;
  warnings: string[];
  reason?: string;
}

const MAX_BODY_BYTES = 64 * 1024;
const MAX_EXPECTED_CHARS = 4000;
const MAX_CONFLICT_NOTE_CHARS = 500;
const MAX_URL_CHARS = 2048;
const CONFLICT_TYPES = new Set<Conflict['type']>([
  'source_mismatch',
  'license_revision',
  'license_change',
  'additional_terms',
  'file_level',
]);
const CORRECTION_TYPES = new Set<CorrectionType>([
  'evidence_link',
  'license_text',
  'metadata',
  'usage_rule',
]);
const CORRECTION_TYPE_ALIASES: Record<string, CorrectionType> = {
  evidence_link: 'evidence_link',
  'evidence link or public license text automated': 'evidence_link',
  license_text: 'license_text',
  'license text interpretation manual review': 'license_text',
  metadata: 'metadata',
  'family metadata manual review': 'metadata',
  usage_rule: 'usage_rule',
  'usage rule or status manual review': 'usage_rule',
};
const CONFLICT_TYPE_ALIASES: Record<string, Conflict['type']> = {
  source_mismatch: 'source_mismatch',
  'sources disagree': 'source_mismatch',
  license_revision: 'license_revision',
  'same license different revision': 'license_revision',
  license_change: 'license_change',
  'license changed between versions': 'license_change',
  additional_terms: 'additional_terms',
  'additional terms': 'additional_terms',
  file_level: 'file_level',
  'file level term': 'file_level',
};

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function cleanValue(value: string): string {
  let text = value.replace(/\r\n/g, '\n').trim();
  if (!text || /^_?no response_?$/i.test(text)) return '';
  text = text.replace(/^`+|`+$/g, '').replace(/^<+|>+$/g, '').trim();
  const markdownLink = text.match(/^\[[^\]]*\]\((https:\/\/[^)\s]+)\)$/);
  if (markdownLink) text = markdownLink[1];
  return text;
}

function normalizeHeading(value: string): string {
  return value
    .toLowerCase()
    .replace(/[()[\]{}:：,.;\-–—]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitIssueSections(body: string): Map<string, string> {
  const sections = new Map<string, string>();
  const normalized = body.replace(/\r\n/g, '\n');
  const heading = /^#{2,3}\s+(.+?)\s*$/gm;
  const matches = [...normalized.matchAll(heading)];
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const start = (match.index ?? 0) + match[0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index ?? normalized.length : normalized.length;
    sections.set(normalizeHeading(match[1]), cleanValue(normalized.slice(start, end)));
  }
  return sections;
}

function section(sections: Map<string, string>, prefix: string): string {
  for (const [key, value] of sections) {
    if (key === prefix || key.startsWith(`${prefix} `)) return value;
  }
  return '';
}

function parseHttpsUrl(value: string, field: string): string {
  if (!value) throw new Error(`${field} is required`);
  if (value.length > MAX_URL_CHARS) throw new Error(`${field} is too long`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${field} is not a valid URL`);
  }
  if (url.protocol !== 'https:') throw new Error(`${field} must use https`);
  if (url.username || url.password) throw new Error(`${field} must not contain credentials`);
  return url.toString();
}

function parseIssueEnvelope(raw: unknown): CorrectionIssue {
  if (!isObject(raw)) throw new Error('issue payload must be a JSON object');
  const number = raw.number;
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) {
    throw new Error('issue payload is missing a valid number');
  }
  const urlValue = stringValue(raw.url) || stringValue(raw.html_url);
  const url = parseHttpsUrl(urlValue, 'issue url');
  const body = stringValue(raw.body);
  if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) {
    throw new Error('issue body is too large');
  }
  const authorObj = isObject(raw.author) ? raw.author : isObject(raw.user) ? raw.user : {};
  const author = stringValue(authorObj.login) || 'unknown';
  const createdAt = stringValue(raw.createdAt) || stringValue(raw.created_at) || new Date().toISOString();
  return {
    number,
    url,
    title: stringValue(raw.title),
    body,
    author,
    createdAt,
  };
}

export function parseCorrectionIssue(raw: unknown): ParsedCorrection {
  const issue = parseIssueEnvelope(raw);
  const sections = splitIssueSections(issue.body);
  const familyId = section(sections, 'font family id');
  const versionId = section(sections, 'version id');
  const currentEvidenceUrl = section(sections, 'current evidence url');
  const expectedValue = section(sections, 'expected value and rationale');
  const source = section(sections, 'public source');
  const expectedShaValue = section(sections, 'source sha256');
  const conflictTypeValue = normalizeHeading(section(sections, 'conflict type'));
  const conflictNoteValue = section(sections, 'conflict note');
  const correctionTypeValue = normalizeHeading(section(sections, 'correction type') || 'evidence_link');

  if (!/^fam_[A-Za-z0-9]+$/.test(familyId)) throw new Error('family-id is invalid');
  if (versionId && !/^ver_[A-Za-z0-9]+$/.test(versionId)) throw new Error('version-id is invalid');
  const correctionType = CORRECTION_TYPE_ALIASES[correctionTypeValue];
  if (!correctionType || !CORRECTION_TYPES.has(correctionType)) {
    throw new Error('correction-type is invalid');
  }

  const sourceUrl = source ? parseHttpsUrl(source, 'public source') : null;
  const currentEvidence = currentEvidenceUrl
    ? parseHttpsUrl(currentEvidenceUrl, 'current evidence URL')
    : null;

  const expectedSha256 = expectedShaValue.toLowerCase();
  if (expectedSha256 && !/^[a-f0-9]{64}$/.test(expectedSha256)) {
    throw new Error('source SHA256 must be 64 hexadecimal characters');
  }

  const conflictType = conflictTypeValue ? CONFLICT_TYPE_ALIASES[conflictTypeValue] ?? null : null;
  if (conflictTypeValue && (!conflictType || !CONFLICT_TYPES.has(conflictType))) {
    throw new Error('conflict-type is invalid');
  }
  if (conflictNoteValue.length > MAX_CONFLICT_NOTE_CHARS) {
    throw new Error('conflict-note is too long');
  }
  if (conflictType && !conflictNoteValue) {
    throw new Error('conflict-note is required when conflict-type is set');
  }
  if (expectedValue.length > MAX_EXPECTED_CHARS) throw new Error('expected value is too long');

  return {
    issueNumber: issue.number,
    issueUrl: issue.url,
    title: issue.title,
    submittedBy: issue.author,
    submittedAt: issue.createdAt,
    correctionType,
    familyId,
    versionId: versionId || null,
    currentEvidenceUrl: currentEvidence,
    sourceUrl,
    expectedSha256: expectedSha256 || null,
    conflictType,
    conflictNote: conflictNoteValue || null,
    expectedText: expectedValue || null,
  };
}

export async function readCorrectionIssue(path: string): Promise<ParsedCorrection> {
  return parseCorrectionIssue(await readJson<unknown>(path));
}

function isTextualContentType(value: string | null): boolean {
  if (!value) return true;
  const type = value.toLowerCase().split(';')[0].trim();
  return (
    type.startsWith('text/') ||
    type === 'application/json' ||
    type === 'application/ld+json' ||
    type === 'application/xml' ||
    type === 'application/xhtml+xml'
  );
}

function sourceTypeForUrl(url: string): Evidence['sourceType'] {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === 'raw.githubusercontent.com' || host === 'github.com') return 'repository_file';
    if (host === 'fonts.google.com') return 'official_documentation';
  } catch {
    // ignore
  }
  return 'other';
}

function revisionFromUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== 'raw.githubusercontent.com') return undefined;
    const revision = parsed.pathname.split('/')[3];
    return revision && /^[0-9a-f]{7,40}$/i.test(revision) ? revision : undefined;
  } catch {
    return undefined;
  }
}

function appendResult(result: CorrectionResult, path: string | undefined): Promise<void> {
  return path ? writeJson(path, result) : Promise.resolve();
}

export interface ApplyCorrectionOptions {
  issueFile: string;
  dryRun?: boolean;
  reportPath?: string;
}

export async function applyCorrection(options: ApplyCorrectionOptions): Promise<CorrectionResult> {
  let parsed: ParsedCorrection;
  try {
    parsed = await readCorrectionIssue(options.issueFile);
  } catch (error) {
    const result: CorrectionResult = {
      status: 'rejected',
      issueNumber: 0,
      issueUrl: '',
      warnings: [],
      reason: error instanceof Error ? error.message : String(error),
    };
    await appendResult(result, options.reportPath);
    return result;
  }

  let knownFamilyId: string | null = null;
  let knownVersionId: string | null = null;
  const recordOutcome = async (result: CorrectionResult): Promise<void> => {
    if (options.dryRun) return;
    if (result.status !== 'rejected' && result.status !== 'manual_review' && result.status !== 'duplicate') return;
    const event = buildCorrectionOutcomeEvent({
      status: result.status,
      issueNumber: result.issueNumber,
      issueUrl: result.issueUrl,
      familyId: knownFamilyId,
      versionId: knownVersionId,
      submittedAt: parsed.submittedAt,
      reason: result.reason ?? (result.warnings.length ? result.warnings.join('; ') : null),
    });
    await recordReviewEvent(event);
  };

  const rejected = async (reason: string, warnings: string[] = []): Promise<CorrectionResult> => {
    const result: CorrectionResult = {
      status: 'rejected',
      issueNumber: parsed.issueNumber,
      issueUrl: parsed.issueUrl,
      familyId: parsed.familyId,
      versionId: parsed.versionId,
      warnings,
      reason,
    };
    await recordOutcome(result);
    await appendResult(result, options.reportPath);
    return result;
  };

  if (parsed.correctionType !== 'evidence_link') {
    const result: CorrectionResult = {
      status: 'manual_review',
      issueNumber: parsed.issueNumber,
      issueUrl: parsed.issueUrl,
      familyId: parsed.familyId,
      versionId: parsed.versionId,
      warnings: [],
      reason: `correction-type ${parsed.correctionType} is not auto-applied`,
    };
    await recordOutcome(result);
    await appendResult(result, options.reportPath);
    return result;
  }

  if (!parsed.sourceUrl) return rejected('public source is required');

  const [families, versions, allEvidence] = await Promise.all([
    loadCollection<Family>('families'),
    loadCollection<Version>('versions'),
    loadCollection<Evidence>('evidence'),
  ]);
  const family = families.find((item) => item.id === parsed.familyId);
  if (!family) return rejected(`family ${parsed.familyId} not found`);
  knownFamilyId = family.id;

  const candidates = await readJson<Candidate[]>(join(getDataDir(), 'imports', 'candidates.json'));
  const familyCandidates = candidates.filter(
    (item) =>
      (item.status ?? 'confirmed') === 'confirmed' &&
      candidateFamilyId(item) === parsed.familyId,
  );
  if (familyCandidates.length === 0) {
    return rejected(`no confirmed candidate for family ${parsed.familyId}`);
  }

  const evidenceById = new Map(allEvidence.map((item) => [item.id, item]));
  const candidateEvidenceIds = (candidate: Candidate): string[] => {
    if (candidate.evidenceIds?.length) return candidate.evidenceIds;
    return allEvidence.filter((item) => item.sourceId === candidate.sourceId).map((item) => item.id);
  };
  const hasEvidenceUrl = (candidate: Candidate, url: string): boolean =>
    candidateEvidenceIds(candidate).some((id) => {
      const evidence = evidenceById.get(id);
      return evidence?.sourceUrl === url || evidence?.finalUrl === url;
    });

  let matches = familyCandidates;
  if (parsed.versionId) {
    if (!versions.some((item) => item.id === parsed.versionId)) {
      return rejected(`version ${parsed.versionId} not found`);
    }
    knownVersionId = parsed.versionId;
    matches = matches.filter((candidate) => candidateVersionId(candidate) === parsed.versionId);
    if (matches.length === 0) {
      return rejected(`version ${parsed.versionId} does not belong to family ${parsed.familyId}`);
    }
  }
  if (parsed.currentEvidenceUrl) {
    matches = matches.filter((candidate) => hasEvidenceUrl(candidate, parsed.currentEvidenceUrl!));
    if (matches.length === 0) {
      return rejected('current evidence URL is not linked to the target candidate');
    }
  }
  if (!parsed.versionId && !parsed.currentEvidenceUrl && matches.length > 1) {
    return rejected('family has multiple versions; provide version-id or current evidence URL');
  }
  if (matches.length !== 1) {
    return rejected(`could not resolve a unique candidate (${matches.length} matches)`);
  }

  const candidate = matches[0];
  const currentEvidence = parsed.currentEvidenceUrl
    ? candidateEvidenceIds(candidate)
        .map((id) => evidenceById.get(id))
        .find(
          (item): item is Evidence =>
            Boolean(item) && (item!.sourceUrl === parsed.currentEvidenceUrl || item!.finalUrl === parsed.currentEvidenceUrl),
        )
    : undefined;

  const warnings: string[] = [];
  if (currentEvidence) {
    try {
      const current = await safeFetchText(currentEvidence.sourceUrl, {
        maxBytes: 1_000_000,
        timeoutMs: 20_000,
      });
      const currentHash = sha256(current.text);
      if (currentHash !== currentEvidence.contentHash) {
        warnings.push(
          `current evidence content hash changed (${currentEvidence.contentHash.slice(0, 12)} → ${currentHash.slice(0, 12)})`,
        );
      }
    } catch (error) {
      warnings.push(
        `current evidence URL is not reachable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  let fetched;
  try {
    fetched = await safeFetchText(parsed.sourceUrl, {
      maxBytes: 1_000_000,
      timeoutMs: 20_000,
    });
  } catch (error) {
    return rejected(
      `public source is not reachable: ${error instanceof Error ? error.message : String(error)}`,
      warnings,
    );
  }
  if (!isTextualContentType(fetched.contentType)) {
    return rejected(`public source must be a text document (got ${fetched.contentType})`, warnings);
  }
  if (!fetched.text.trim()) return rejected('public source is empty', warnings);

  const contentHash = sha256(fetched.text);
  if (parsed.expectedSha256 && contentHash !== parsed.expectedSha256) {
    return rejected(
      `source SHA256 mismatch (expected ${parsed.expectedSha256.slice(0, 12)}, got ${contentHash.slice(0, 12)})`,
      warnings,
    );
  }

  const evidenceId = `ev_${contentHash.slice(0, 24)}`;
  const existingEvidence = evidenceById.get(evidenceId);
  const existingCorrectionId = `corr_${parsed.issueNumber}`;
  try {
    const existingCorrection = await readJson<Correction>(
      join(getDataDir(), 'corrections', `${existingCorrectionId}.json`),
    );
    if (existingCorrection.contentHash !== contentHash) {
      return rejected(
        `issue #${parsed.issueNumber} was already applied with a different source hash`,
        warnings,
      );
    }
    const duplicate: CorrectionResult = {
      status: 'duplicate',
      issueNumber: parsed.issueNumber,
      issueUrl: parsed.issueUrl,
      familyId: parsed.familyId,
      familyName: family.name,
      versionId: parsed.versionId,
      candidateId: candidate.id,
      evidenceId,
      contentHash,
      warnings,
      reason: 'correction already recorded',
    };
    await recordOutcome(duplicate);
    await appendResult(duplicate, options.reportPath);
    return duplicate;
  } catch {
    // no prior correction record
  }

  const inheritedEvidence = candidateEvidenceIds(candidate)
    .map((id) => evidenceById.get(id))
    .filter((item): item is Evidence => Boolean(item));
  const hashes = new Set(inheritedEvidence.map((item) => item.contentHash));
  hashes.add(contentHash);
  let conflictAdded = false;
  let conflict: Conflict | null = candidate.conflict ?? null;
  if (hashes.size > 1 && !candidate.conflict) {
    if (!parsed.conflictType || !parsed.conflictNote) {
      return rejected(
        'new evidence differs from the recorded source; provide conflict-type and conflict-note for review',
        warnings,
      );
    }
    conflict = {
      type: parsed.conflictType,
      materiality: 'substantive',
      note: `${parsed.conflictNote} (community correction #${parsed.issueNumber}; ${parsed.issueUrl})`,
    };
    conflictAdded = true;
  }

  const alreadyLinked = candidateEvidenceIds(candidate).includes(evidenceId);
  const applied = !alreadyLinked || !existingEvidence;
  const nextEvidenceIds = [...new Set([...candidateEvidenceIds(candidate), evidenceId])].sort();

  const result: CorrectionResult = {
    status: applied ? 'applied' : 'duplicate',
    issueNumber: parsed.issueNumber,
    issueUrl: parsed.issueUrl,
    familyId: parsed.familyId,
    familyName: family.name,
    versionId: parsed.versionId,
    candidateId: candidate.id,
    evidenceId,
    contentHash,
    conflictAdded,
    conflict,
    warnings,
  };

  if (!applied) {
    result.reason = 'evidence content is already linked to this candidate';
    await recordOutcome(result);
    await appendResult(result, options.reportPath);
    return result;
  }

  if (options.dryRun) {
    result.reason = 'dry-run: no files written';
    await appendResult(result, options.reportPath);
    return result;
  }

  if (!existingEvidence) {
    const evidence: Evidence = {
      id: evidenceId,
      sourceId: `community-${parsed.issueNumber}`,
      sourceType: sourceTypeForUrl(parsed.sourceUrl),
      sourceUrl: parsed.sourceUrl,
      finalUrl: fetched.finalUrl,
      sourceRevision: revisionFromUrl(parsed.sourceUrl),
      contentHash,
      retrievedAt: fetched.fetchedAt,
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      notes: `Community correction from ${parsed.issueUrl}; source content is not independently verified. Full text not stored by default.`,
      rights: 'third-party-original',
      fontVersionIds: [],
      fontFileIds: [],
      licenseIds: [],
    };
    await writeJson(join(getDataDir(), 'evidence', `${evidenceId}.json`), evidence);
  }

  const nextCandidate: Candidate = {
    ...candidate,
    evidenceIds: nextEvidenceIds,
    ...(conflictAdded && conflict ? { conflict } : {}),
  };
  const nextCandidates = candidates.map((item) => (item.id === candidate.id ? nextCandidate : item));
  await writeJson(join(getDataDir(), 'imports', 'candidates.json'), nextCandidates);

  const correction: Correction = {
    id: existingCorrectionId,
    issueNumber: parsed.issueNumber,
    issueUrl: parsed.issueUrl,
    submittedBy: parsed.submittedBy,
    submittedAt: parsed.submittedAt,
    familyId: parsed.familyId,
    versionId: parsed.versionId,
    candidateId: candidate.id,
    correctionType: 'evidence_link',
    currentEvidenceUrl: parsed.currentEvidenceUrl,
    sourceUrl: parsed.sourceUrl,
    contentHash,
    expectedSha256: parsed.expectedSha256,
    evidenceId,
    status: 'applied',
    conflictAdded,
    conflict,
    expectedText: parsed.expectedText,
    note: parsed.expectedText ? 'Expected value retained for human review.' : null,
    appliedAt: new Date().toISOString(),
  };
  await writeJson(join(getDataDir(), 'corrections', `${correction.id}.json`), correction);

  await appendResult(result, options.reportPath);
  return result;
}
