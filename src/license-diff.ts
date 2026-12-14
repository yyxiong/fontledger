import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { candidateFamilyId, candidateVersionId } from './identity.js';
import {
  buildLicenseDiffReport,
  diffLicenseTexts,
  normalizeLicenseText,
  renderLicenseDiffRss,
  type ConflictRef,
  type ReportSourceMeta,
} from './license-diff-core.js';
import {
  LICENSE_DIFF_QUEUE_FILE,
  LICENSE_DIFF_RECORDS_DIR,
  LICENSE_DIFFS_DIR,
  LicenseDiffReportSchema,
  LicenseDiffReviewQueueItemSchema,
  LicenseDiffReviewQueueSchema,
  type LicenseDiffReport,
  type LicenseDiffReviewQueueItem,
} from './license-diff-schema.js';
import type { Candidate, Conflict, Evidence, Source } from './types.js';
import { isPublicHttpsUrl } from './public-url.js';
import { getDataDir, readJson, safeFetchText, sha256, writeJson } from './util.js';

export class LicenseDiffInputError extends Error {
  exitCode = 2;
}

function inputError(message: string): never {
  throw new LicenseDiffInputError(message);
}

export interface FetchTextResult {
  text: string;
  finalUrl: string;
  sha256: string;
  fetchedAt: string;
}

export type FetchTextFn = (url: string) => Promise<FetchTextResult>;

const defaultFetchText: FetchTextFn = async (url) => {
  const result = await safeFetchText(url, { maxBytes: 2_000_000 });
  return {
    text: result.text,
    finalUrl: result.finalUrl,
    sha256: result.sha256,
    fetchedAt: result.fetchedAt,
  };
};

export interface LoadedLicenseInput {
  summary: LicenseDiffReport['before'];
  text: string;
  warnings: string[];
}

export interface LicenseDiffResult {
  report: LicenseDiffReport;
  warnings: string[];
}

function buildLoadedInput(
  meta: Omit<LicenseDiffReport['before'], 'normalizedHash' | 'byteLength'>,
  text: string,
  byteLength: number,
  warnings: string[] = [],
): LoadedLicenseInput {
  return {
    summary: {
      ...meta,
      normalizedHash: sha256(normalizeLicenseText(text)),
      byteLength,
    },
    text,
    warnings,
  };
}

export async function loadLicenseInputFromSpec(
  spec: string,
  options: { fetchText?: FetchTextFn; dataDir?: string } = {},
): Promise<LoadedLicenseInput> {
  const fetchText = options.fetchText ?? defaultFetchText;
  const dataDir = options.dataDir ?? getDataDir();
  const value = spec.trim();
  if (!value) inputError('license input must not be empty');

  if (value.startsWith('evidence:')) {
    const evidenceId = value.slice('evidence:'.length).trim();
    if (!/^ev_[A-Za-z0-9]+$/.test(evidenceId)) inputError(`invalid evidence id: ${evidenceId}`);
    let evidence: Evidence;
    try {
      evidence = await readJson<Evidence>(join(dataDir, 'evidence', `${evidenceId}.json`));
    } catch {
      inputError(`evidence not found: ${evidenceId}`);
    }
    if (!isPublicHttpsUrl(evidence.sourceUrl)) inputError(`evidence ${evidenceId} has no public https source URL`);
    const fetched = await fetchText(evidence.sourceUrl);
    const warnings: string[] = [];
    if (fetched.sha256 !== evidence.contentHash) {
      warnings.push(
        `evidence ${evidenceId} content hash changed (${evidence.contentHash.slice(0, 12)} → ${fetched.sha256.slice(0, 12)})`,
      );
    }
    return buildLoadedInput(
      {
        source: 'evidence',
        label: evidenceId,
        url: evidence.sourceUrl,
        evidenceId,
        version: null,
        retrievedAt: evidence.retrievedAt,
        contentHash: fetched.sha256,
      },
      fetched.text,
      Buffer.byteLength(fetched.text, 'utf8'),
      warnings,
    );
  }

  if (/^https?:\/\//i.test(value)) {
    if (!isPublicHttpsUrl(value)) inputError(`refusing non-public URL: ${value}`);
    const fetched = await fetchText(value);
    let label = 'license';
    try {
      label = basename(new URL(value).pathname) || new URL(value).hostname;
    } catch {
      // keep fallback label
    }
    return buildLoadedInput(
      {
        source: 'url',
        label,
        url: fetched.finalUrl || value,
        evidenceId: null,
        version: null,
        retrievedAt: fetched.fetchedAt,
        contentHash: fetched.sha256,
      },
      fetched.text,
      Buffer.byteLength(fetched.text, 'utf8'),
    );
  }

  const path = resolve(value);
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    inputError(`cannot read license file ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const text = bytes.toString('utf8');
  return buildLoadedInput(
    {
      source: 'file',
      label: basename(path),
      url: null,
      evidenceId: null,
      version: null,
      retrievedAt: null,
      contentHash: sha256(bytes),
    },
    text,
    bytes.byteLength,
  );
}

interface ConflictChangeRow {
  sourceId: string;
  versionId: string;
  familyId: string;
  familyName: string;
  type: Conflict['type'];
  note: string;
  evidenceIds: string[];
  hashes: string[];
}

async function readConflicts(dataDir = getDataDir()): Promise<ConflictChangeRow[]> {
  try {
    const rows = await readJson<unknown>(join(dataDir, 'changes', 'conflicts.json'));
    return Array.isArray(rows) ? (rows as ConflictChangeRow[]) : [];
  } catch {
    return [];
  }
}

function hashSetMatches(beforeHash: string, afterHash: string, hashes: string[]): boolean {
  if (beforeHash === afterHash) return false;
  const expected = new Set([beforeHash, afterHash]);
  const actual = new Set(hashes);
  if (actual.size < 2 || expected.size !== actual.size) return false;
  for (const hash of expected) {
    if (!actual.has(hash)) return false;
  }
  return true;
}

export async function matchConflictRefs(
  beforeHash: string,
  afterHash: string,
  sourceId?: string | null,
  dataDir = getDataDir(),
): Promise<ConflictRef[]> {
  const rows = await readConflicts(dataDir);
  return rows
    .filter((row) => {
      if (sourceId && row.sourceId !== sourceId) return false;
      return hashSetMatches(beforeHash, afterHash, row.hashes ?? []);
    })
    .map((row) => ({
      sourceId: row.sourceId,
      versionId: row.versionId,
      familyId: row.familyId,
      familyName: row.familyName,
      type: row.type,
      note: row.note,
    }))
    .sort(
      (a, b) =>
        a.sourceId.localeCompare(b.sourceId) ||
        a.versionId.localeCompare(b.versionId) ||
        a.familyId.localeCompare(b.familyId),
    );
}

async function resolveSourceMeta(sourceId: string, dataDir = getDataDir()): Promise<{
  source: Source;
  meta: ReportSourceMeta;
  conflictRows: ConflictChangeRow[];
}> {
  let sources: Source[];
  try {
    sources = await readJson<Source[]>(join(dataDir, 'sources.json'));
  } catch {
    inputError('sources.json is missing or invalid');
  }
  const source = sources.find((item) => item.id === sourceId);
  if (!source) inputError(`source not found: ${sourceId}`);
  const conflictRows = (await readConflicts(dataDir)).filter((row) => row.sourceId === sourceId);
  const conflict = conflictRows[0];
  let familyId: string | null = conflict?.familyId ?? null;
  let familyName: string | null = conflict?.familyName ?? null;
  let versionId: string | null = conflict?.versionId ?? null;
  if (!familyId) {
    try {
      const candidates = await readJson<Candidate[]>(join(dataDir, 'imports', 'candidates.json'));
      const candidate = candidates.find((item) => item.sourceId === sourceId);
      if (candidate) {
        familyId = candidateFamilyId(candidate);
        familyName = candidate.name;
        versionId = candidateVersionId(candidate);
      }
    } catch {
      // 没有候选人时保留 family 信息为空，供人工复核
    }
  }
  return {
    source,
    meta: {
      id: source.id,
      name: source.name,
      familyId,
      familyName,
      versionId,
    },
    conflictRows,
  };
}

function sourceMetaFromRefs(refs: ConflictRef[]): ReportSourceMeta | null {
  if (refs.length !== 1) return null;
  const ref = refs[0];
  return {
    id: ref.sourceId,
    name: ref.familyName,
    familyId: ref.familyId,
    familyName: ref.familyName,
    versionId: ref.versionId,
  };
}

export async function diffLicenseSpecs(
  beforeSpec: string,
  afterSpec: string,
  options: {
    sourceId?: string | null;
    fetchText?: FetchTextFn;
    dataDir?: string;
  } = {},
): Promise<LicenseDiffResult> {
  const dataDir = options.dataDir ?? getDataDir();
  const [before, after] = await Promise.all([
    loadLicenseInputFromSpec(beforeSpec, { fetchText: options.fetchText, dataDir }),
    loadLicenseInputFromSpec(afterSpec, { fetchText: options.fetchText, dataDir }),
  ]);
  const warnings = [...before.warnings, ...after.warnings];
  let source: ReportSourceMeta | null = null;
  if (options.sourceId) {
    const resolved = await resolveSourceMeta(options.sourceId, dataDir);
    source = resolved.meta;
  }
  const conflictRefs = await matchConflictRefs(
    before.summary.contentHash,
    after.summary.contentHash,
    options.sourceId ?? null,
    dataDir,
  );
  if (!source) source = sourceMetaFromRefs(conflictRefs);
  const report = buildLicenseDiffReport({
    before: before.summary,
    after: after.summary,
    beforeText: before.text,
    afterText: after.text,
    source,
    conflictRefs,
  });
  return { report, warnings };
}

export async function diffLicenseSource(
  sourceId: string,
  options: { fetchText?: FetchTextFn; dataDir?: string } = {},
): Promise<LicenseDiffResult> {
  const dataDir = options.dataDir ?? getDataDir();
  const fetchText = options.fetchText ?? defaultFetchText;
  const { source, meta } = await resolveSourceMeta(sourceId, dataDir);
  const historyUrl = source.licenseHistory?.[0];
  if (!historyUrl) {
    inputError(`source ${sourceId} has no licenseHistory URL to diff against`);
  }
  if (!isPublicHttpsUrl(historyUrl) || !isPublicHttpsUrl(source.licenseUrl)) {
    inputError(`source ${sourceId} license URLs must use https`);
  }
  const [beforeFetched, afterFetched] = await Promise.all([
    fetchText(historyUrl),
    fetchText(source.licenseUrl),
  ]);
  const before = buildLoadedInput(
    {
      source: 'source',
      label: `${source.name} (licenseHistory)`,
      url: historyUrl,
      evidenceId: null,
      version: null,
      retrievedAt: beforeFetched.fetchedAt,
      contentHash: beforeFetched.sha256,
    },
    beforeFetched.text,
    Buffer.byteLength(beforeFetched.text, 'utf8'),
  );
  const after = buildLoadedInput(
    {
      source: 'source',
      label: `${source.name} (current)`,
      url: source.licenseUrl,
      evidenceId: null,
      version: source.version ?? null,
      retrievedAt: afterFetched.fetchedAt,
      contentHash: afterFetched.sha256,
    },
    afterFetched.text,
    Buffer.byteLength(afterFetched.text, 'utf8'),
  );
  const conflictRefs = await matchConflictRefs(
    before.summary.contentHash,
    after.summary.contentHash,
    sourceId,
    dataDir,
  );
  const report = buildLicenseDiffReport({
    before: before.summary,
    after: after.summary,
    beforeText: before.text,
    afterText: after.text,
    source: meta,
    conflictRefs,
  });
  return { report, warnings: [...before.warnings, ...after.warnings] };
}

// ---------- review queue / conflict + correction feedback ----------

export function reviewQueuePath(dataDir = getDataDir()): string {
  return join(dataDir, LICENSE_DIFFS_DIR, LICENSE_DIFF_QUEUE_FILE);
}

export function diffRecordPath(diffId: string, dataDir = getDataDir()): string {
  return join(dataDir, LICENSE_DIFFS_DIR, LICENSE_DIFF_RECORDS_DIR, `${diffId}.json`);
}

export async function readReviewQueue(dataDir = getDataDir()): Promise<LicenseDiffReviewQueueItem[]> {
  const path = reviewQueuePath(dataDir);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    inputError(`cannot read license diff review queue: ${String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    inputError(`license diff review queue is not valid JSON: ${String(error)}`);
  }
  const result = LicenseDiffReviewQueueSchema.safeParse(parsed);
  if (!result.success) {
    inputError(
      `license diff review queue schema error: ${result.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  }
  return result.data;
}

export async function persistDiffRecord(
  report: LicenseDiffReport,
  dataDir = getDataDir(),
): Promise<string> {
  const parsed = LicenseDiffReportSchema.safeParse(report);
  if (!parsed.success) {
    inputError(
      `license diff report schema error: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  }
  const path = diffRecordPath(report.id, dataDir);
  await writeJson(path, parsed.data);
  return path;
}

export function buildReviewQueueItem(
  report: LicenseDiffReport,
  options: {
    sourceId?: string | null;
    familyId?: string | null;
    familyName?: string | null;
    versionId?: string | null;
    detectedAt?: string | null;
  } = {},
): LicenseDiffReviewQueueItem {
  if (!report.review.required || report.changeTypes.length === 0) {
    inputError('no substantive license text change to queue');
  }
  const conflictRef = report.conflictRefs[0] ?? null;
  const sourceId = options.sourceId ?? report.source?.id ?? conflictRef?.sourceId ?? null;
  const familyId = options.familyId ?? report.source?.familyId ?? conflictRef?.familyId ?? null;
  const familyName = options.familyName ?? report.source?.familyName ?? conflictRef?.familyName ?? null;
  const versionId = options.versionId ?? report.source?.versionId ?? conflictRef?.versionId ?? null;
  const afterUrl = isPublicHttpsUrl(report.after.url) ? report.after.url : null;
  const beforeUrl = isPublicHttpsUrl(report.before.url) ? report.before.url : null;

  let correctionDraft: LicenseDiffReviewQueueItem['correctionDraft'] = null;
  if (familyId && afterUrl) {
    const expectedText = `License texts differ: ${report.summary.changedClauses} changed clause(s) (types: ${report.changeTypes.join(', ')}); affected dimensions: ${report.affectedDimensions.join(', ') || 'none'}. Review required; text changes only, no legal conclusion.`;
    correctionDraft = {
      correctionType: 'license_text',
      familyId,
      versionId,
      currentEvidenceUrl: beforeUrl,
      sourceUrl: afterUrl,
      expectedSha256: report.after.contentHash,
      expectedText: expectedText.slice(0, 4000),
      conflictType: conflictRef?.type ?? null,
      conflictNote: conflictRef?.note ? conflictRef.note.slice(0, 500) : null,
    };
  }

  const item: LicenseDiffReviewQueueItem = {
    id: report.review.queueItemId,
    diffId: report.id,
    status: 'pending',
    sourceId,
    familyId,
    familyName,
    versionId,
    beforeHash: report.before.contentHash,
    afterHash: report.after.contentHash,
    changeTypes: report.changeTypes,
    affectedDimensions: report.affectedDimensions,
    changedClauses: report.summary.changedClauses,
    textSimilarity: report.summary.textSimilarity,
    formattingOnly: report.formattingOnly,
    reviewReasons: report.review.reasons,
    conflictRef,
    correctionDraft,
    detectedAt: options.detectedAt ?? report.after.retrievedAt ?? report.before.retrievedAt ?? null,
    wordingGate: report.wordingGate,
  };
  const parsed = LicenseDiffReviewQueueItemSchema.safeParse(item);
  if (!parsed.success) {
    inputError(
      `license diff queue item schema error: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  }
  return parsed.data;
}

export async function upsertReviewQueueItem(
  item: LicenseDiffReviewQueueItem,
  dataDir = getDataDir(),
): Promise<{ queue: LicenseDiffReviewQueueItem[]; added: boolean; skipped: boolean }> {
  const queue = await readReviewQueue(dataDir);
  const index = queue.findIndex((row) => row.id === item.id);
  if (index >= 0) {
    // 已进入人工处理流程的条目保持原状态，避免重跑覆盖审核结果。
    if (queue[index].status !== 'pending') {
      return { queue, added: false, skipped: true };
    }
    queue[index] = item;
    const sorted = [...queue].sort((a, b) => a.id.localeCompare(b.id));
    await writeJson(reviewQueuePath(dataDir), sorted);
    return { queue: sorted, added: false, skipped: false };
  }
  queue.push(item);
  const sorted = queue.sort((a, b) => a.id.localeCompare(b.id));
  await writeJson(reviewQueuePath(dataDir), sorted);
  return { queue: sorted, added: true, skipped: false };
}

export interface ConflictLicenseDiffLink {
  queueItemId: string;
  diffId: string;
  changeTypes: string[];
  affectedDimensions: string[];
  changedClauses: number;
  textSimilarity: number;
  formattingOnly: boolean;
  wordingGate: 'pending_legal_review';
}

export interface ConflictWithLicenseDiff {
  sourceId: string;
  hashes: string[];
  licenseDiff?: ConflictLicenseDiffLink;
}

export function applyLicenseDiffSummaries<T extends ConflictWithLicenseDiff>(
  conflicts: T[],
  queue: LicenseDiffReviewQueueItem[],
): Array<T & { licenseDiff?: ConflictLicenseDiffLink }> {
  return conflicts.map((conflict) => {
    const matches = queue
      .filter((item) => {
        if (item.status === 'dismissed') return false;
        if (item.sourceId && item.sourceId !== conflict.sourceId) return false;
        return hashSetMatches(item.beforeHash, item.afterHash, conflict.hashes ?? []);
      })
      .sort((a, b) => a.id.localeCompare(b.id));
    if (matches.length === 0) return conflict;
    const item = matches[0];
    return {
      ...conflict,
      licenseDiff: {
        queueItemId: item.id,
        diffId: item.diffId,
        changeTypes: item.changeTypes,
        affectedDimensions: item.affectedDimensions,
        changedClauses: item.changedClauses,
        textSimilarity: item.textSimilarity,
        formattingOnly: item.formattingOnly,
        wordingGate: 'pending_legal_review',
      },
    };
  });
}

export async function attachReviewQueueToConflicts(
  queue: LicenseDiffReviewQueueItem[],
  dataDir = getDataDir(),
): Promise<number> {
  const path = join(dataDir, 'changes', 'conflicts.json');
  let conflicts: ConflictWithLicenseDiff[];
  try {
    conflicts = await readJson<ConflictWithLicenseDiff[]>(path);
  } catch {
    return 0;
  }
  if (!Array.isArray(conflicts)) return 0;
  const next = applyLicenseDiffSummaries(conflicts, queue);
  let updated = 0;
  for (let i = 0; i < conflicts.length; i++) {
    if (JSON.stringify(conflicts[i]) !== JSON.stringify(next[i])) updated++;
  }
  if (updated > 0) await writeJson(path, next);
  return updated;
}

const CONFLICT_TYPE_LABELS: Record<Conflict['type'], string> = {
  source_mismatch: 'Sources disagree',
  license_revision: 'Same license, different revision',
  license_change: 'License changed between versions',
  additional_terms: 'Additional terms',
  file_level: 'File-level term',
};

export function renderCorrectionIssueMarkdown(item: LicenseDiffReviewQueueItem): string | null {
  const draft = item.correctionDraft;
  if (!draft) return null;
  const lines = [
    '### Correction type',
    draft.correctionType === 'evidence_link'
      ? 'Evidence link or public license text (automated)'
      : 'License text interpretation (manual review)',
    '### Font family ID',
    draft.familyId,
    ...(draft.versionId ? ['### Version ID', draft.versionId] : []),
    ...(draft.currentEvidenceUrl ? ['### Current evidence URL', draft.currentEvidenceUrl] : []),
    '### Expected value and rationale',
    draft.expectedText,
    '### Public source',
    draft.sourceUrl,
    '### Source SHA256',
    draft.expectedSha256,
  ];
  if (draft.conflictType) {
    lines.push('### Conflict type', CONFLICT_TYPE_LABELS[draft.conflictType]);
    if (draft.conflictNote) lines.push('### Conflict note', draft.conflictNote);
  }
  lines.push(
    '### Confirmation',
    '- [x] Text-only diff summary generated for review; no legal conclusion is included.',
  );
  return `${lines.join('\n')}\n`;
}

export async function writeCorrectionIssueDraft(
  item: LicenseDiffReviewQueueItem,
  directory: string,
): Promise<string | null> {
  const markdown = renderCorrectionIssueMarkdown(item);
  if (!markdown) return null;
  const path = join(directory, `${item.id}.md`);
  await mkdir(directory, { recursive: true });
  await writeFile(path, markdown, 'utf8');
  return path;
}

// ---------- backtest ----------

export interface LicenseDiffBacktestCase {
  id: string;
  kind?: string;
  description?: string;
  before: { text?: string; file?: string };
  after: { text?: string; file?: string };
  expected: {
    formattingOnly?: boolean;
    substantive?: boolean;
    changeTypes?: string[];
    affectedDimensions?: string[];
    allowAdditionalDimensions?: boolean;
  };
}

export interface LicenseDiffBacktestResult {
  schemaVersion: 1;
  tool: 'fontledger-license-diff-backtest';
  total: number;
  passed: number;
  failed: number;
  dimensionCases: number;
  dimensionPassed: number;
  dimensionPassRate: number;
  falsePositiveCases: number;
  falsePositiveRate: number;
  legalConclusionViolations: number;
  byKind: Record<string, { total: number; passed: number }>;
  results: Array<{
    id: string;
    kind: string;
    passed: boolean;
    errors: string[];
    actual: {
      formattingOnly: boolean;
      substantiveChanges: boolean;
      changeTypes: string[];
      affectedDimensions: string[];
      changedClauses: number;
    };
  }>;
}

const LEGAL_CONCLUSION_PATTERNS: RegExp[] = [
  /\byou (?:can|cannot|may|must|should|are allowed|are not allowed)\b/i,
  /\b(?:is|are) (?:allowed|not allowed|permitted|not permitted|prohibited|restricted|legal|illegal)\b/i,
  /\bwe recommend\b|\bshould use\b|\blegal advice\b|\bnot legal advice\b/i,
];

export function detectLegalConclusionLeaks(report: LicenseDiffReport): string[] {
  const leaks: string[] = [];
  if (report.wordingGate.status !== 'pending_legal_review') {
    leaks.push('external copy wording gate is not pending_legal_review');
  }
  if (report.wordingGate.externalExplanatoryCopy !== null) {
    leaks.push('external explanatory copy must stay null before legal review');
  }
  const generated = JSON.stringify({
    mode: report.display.mode,
    changeTypes: report.display.changeTypes,
    affectedDimensions: report.display.affectedDimensions,
    clauses: report.display.clauses.map((clause) => ({
      kind: clause.kind,
      changeTypes: clause.changeTypes,
      affectedDimensions: clause.affectedDimensions,
    })),
    reviewReasons: report.review.reasons,
  });
  for (const pattern of LEGAL_CONCLUSION_PATTERNS) {
    if (pattern.test(generated)) leaks.push(`generated display matches ${pattern.source}`);
  }
  const forbiddenKeys = ['status', 'allowed', 'restricted', 'legalConclusion', 'advice', 'recommendation'];
  for (const key of forbiddenKeys) {
    if (Object.prototype.hasOwnProperty.call(report, key)) leaks.push(`report exposes legal conclusion field: ${key}`);
  }
  return leaks;
}

function round4(value: number): number {
  return Math.round(Math.max(0, Math.min(1, value)) * 10000) / 10000;
}

async function textFromCaseInput(
  input: { text?: string; file?: string },
  baseDir: string,
): Promise<string> {
  if (typeof input.text === 'string') return input.text;
  if (input.file) return readFile(resolve(baseDir, input.file), 'utf8');
  inputError('backtest case input requires text or file');
}

export async function runLicenseDiffBacktest(options: {
  casesPath?: string;
  cases?: LicenseDiffBacktestCase[];
} = {}): Promise<LicenseDiffBacktestResult> {
  let cases: LicenseDiffBacktestCase[];
  let baseDir: string;
  if (options.cases) {
    cases = options.cases;
    baseDir = process.cwd();
  } else {
    const casesPath = resolve(
      options.casesPath ?? join(process.cwd(), 'evaluation', 'license-diff', 'cases.json'),
    );
    baseDir = dirname(casesPath);
    let raw: string;
    try {
      raw = await readFile(casesPath, 'utf8');
    } catch (error) {
      inputError(`cannot read backtest cases ${casesPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      inputError(`backtest cases are not valid JSON: ${String(error)}`);
    }
    if (!Array.isArray(parsed)) inputError('backtest cases must be a JSON array');
    cases = parsed as LicenseDiffBacktestCase[];
  }

  const sorted = [...cases].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const results: LicenseDiffBacktestResult['results'] = [];
  const byKind: Record<string, { total: number; passed: number }> = {};
  let passed = 0;
  let dimensionCases = 0;
  let dimensionPassed = 0;
  let falsePositiveCases = 0;
  let legalViolations = 0;

  for (const testCase of sorted) {
    if (!testCase || typeof testCase.id !== 'string' || !testCase.expected) {
      inputError('backtest case requires id and expected fields');
    }
    const beforeText = await textFromCaseInput(testCase.before ?? {}, baseDir);
    const afterText = await textFromCaseInput(testCase.after ?? {}, baseDir);
    const beforeBytes = Buffer.from(beforeText, 'utf8');
    const afterBytes = Buffer.from(afterText, 'utf8');
    const before = buildLoadedInput(
      {
        source: 'file',
        label: `${testCase.id}.before.txt`,
        url: null,
        evidenceId: null,
        version: null,
        retrievedAt: null,
        contentHash: sha256(beforeBytes),
      },
      beforeText,
      beforeBytes.byteLength,
    );
    const after = buildLoadedInput(
      {
        source: 'file',
        label: `${testCase.id}.after.txt`,
        url: null,
        evidenceId: null,
        version: null,
        retrievedAt: null,
        contentHash: sha256(afterBytes),
      },
      afterText,
      afterBytes.byteLength,
    );
    const report = buildLicenseDiffReport({
      before: before.summary,
      after: after.summary,
      beforeText,
      afterText,
    });
    const errors: string[] = [];
    const expected = testCase.expected;
    if (expected.formattingOnly !== undefined && report.formattingOnly !== expected.formattingOnly) {
      errors.push(`formattingOnly: expected ${expected.formattingOnly}, got ${report.formattingOnly}`);
    }
    if (
      expected.substantive !== undefined &&
      report.summary.substantiveChanges !== expected.substantive
    ) {
      errors.push(
        `substantiveChanges: expected ${expected.substantive}, got ${report.summary.substantiveChanges}`,
      );
    }
    if (expected.changeTypes) {
      const expectedTypes = new Set<string>(expected.changeTypes);
      const actualTypes = new Set<string>(report.changeTypes);
      for (const type of expectedTypes) {
        if (!actualTypes.has(type)) errors.push(`missing changeType ${type}`);
      }
      for (const type of actualTypes) {
        if (!expectedTypes.has(type)) errors.push(`unexpected changeType ${type}`);
      }
    }
    let hasUnexpectedDimension = false;
    if (expected.affectedDimensions) {
      dimensionCases++;
      const expectedDims = new Set<string>(expected.affectedDimensions);
      const actualDims = new Set<string>(report.affectedDimensions);
      const missing = [...expectedDims].filter((dim) => !actualDims.has(dim));
      const extra = [...actualDims].filter((dim) => !expectedDims.has(dim));
      for (const dim of missing) errors.push(`missing affectedDimension ${dim}`);
      if (extra.length > 0) {
        hasUnexpectedDimension = true;
        if (!expected.allowAdditionalDimensions) {
          for (const dim of extra) errors.push(`unexpected affectedDimension ${dim}`);
        }
      }
      if (missing.length === 0 && (expected.allowAdditionalDimensions || extra.length === 0)) {
        dimensionPassed++;
      }
    }
    const leaks = detectLegalConclusionLeaks(report);
    legalViolations += leaks.length;
    for (const leak of leaks) errors.push(`legal conclusion leak: ${leak}`);

    const substantiveFalsePositive =
      expected.substantive === false && report.summary.substantiveChanges;
    if (hasUnexpectedDimension || substantiveFalsePositive) falsePositiveCases++;
    const casePassed = errors.length === 0;
    if (casePassed) passed++;
    const kind = testCase.kind ?? 'regression';
    byKind[kind] = byKind[kind] ?? { total: 0, passed: 0 };
    byKind[kind].total++;
    if (casePassed) byKind[kind].passed++;
    results.push({
      id: testCase.id,
      kind,
      passed: casePassed,
      errors,
      actual: {
        formattingOnly: report.formattingOnly,
        substantiveChanges: report.summary.substantiveChanges,
        changeTypes: report.changeTypes,
        affectedDimensions: report.affectedDimensions,
        changedClauses: report.summary.changedClauses,
      },
    });
  }

  return {
    schemaVersion: 1,
    tool: 'fontledger-license-diff-backtest',
    total: sorted.length,
    passed,
    failed: sorted.length - passed,
    dimensionCases,
    dimensionPassed,
    dimensionPassRate: dimensionCases === 0 ? 1 : round4(dimensionPassed / dimensionCases),
    falsePositiveCases,
    falsePositiveRate: sorted.length === 0 ? 0 : round4(falsePositiveCases / sorted.length),
    legalConclusionViolations: legalViolations,
    byKind,
    results,
  };
}

// ---------- CLI ----------

function flagValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) {
    inputError(`missing value for ${name}`);
  }
  return value;
}

async function writeTextFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, 'utf8');
}

function formatReportSummary(report: LicenseDiffReport): string {
  const label = report.source?.familyName ?? report.source?.name ?? report.after.label;
  if (report.identical) return `license-diff: identical · ${label}`;
  if (report.formattingOnly) return `license-diff: formatting-only difference · ${label}`;
  const dims = report.affectedDimensions.join(', ') || 'none';
  const types = report.changeTypes.join(', ') || 'none';
  return [
    `license-diff: ${report.summary.changedClauses} changed clause(s) · ${label}`,
    `  change types: ${types}`,
    `  affected dimensions: ${dims}`,
    `  review queue: ${report.review.required ? report.review.queueItemId : 'not required'}`,
  ].join('\n');
}

interface EmitOptions {
  rest: string[];
  sourceId?: string | null;
}

async function emitResult(result: LicenseDiffResult, options: EmitOptions): Promise<number> {
  const { report, warnings } = result;
  for (const warning of warnings) console.warn(`license-diff warning: ${warning}`);
  const jsonPath = flagValue(options.rest, '--json');
  const rssPath = flagValue(options.rest, '--rss');
  const issueDir = flagValue(options.rest, '--issue-dir');
  const save = options.rest.includes('--save');
  const queue = options.rest.includes('--queue');
  const detectedAt = flagValue(options.rest, '--detected-at') ?? null;
  const publishedAt = flagValue(options.rest, '--published-at') ?? null;
  const feedUrl = flagValue(options.rest, '--feed-url');

  if (jsonPath) await writeJson(resolve(jsonPath), report);
  if (rssPath) {
    await writeTextFile(
      resolve(rssPath),
      renderLicenseDiffRss(report, { publishedAt: publishedAt ?? undefined, feedUrl: feedUrl ?? undefined }),
    );
  }

  let item: LicenseDiffReviewQueueItem | null = null;
  if (report.review.required && (save || queue || issueDir)) {
    if (queue || save) await persistDiffRecord(report);
    if (queue || issueDir) {
      item = buildReviewQueueItem(report, {
        sourceId: options.sourceId ?? null,
        detectedAt,
      });
    }
    if (queue && item) {
      const resultQueue = await upsertReviewQueueItem(item);
      const attached = await attachReviewQueueToConflicts(resultQueue.queue);
      if (resultQueue.skipped) {
        console.log(`  queue: ${item.id} already reviewed; kept existing status`);
      } else {
        console.log(`  queue: ${item.id} (${resultQueue.added ? 'added' : 'updated'})${attached ? ` · ${attached} conflict record(s) linked` : ''}`);
      }
    }
    if (issueDir && item) {
      const path = await writeCorrectionIssueDraft(item, resolve(issueDir));
      if (path) console.log(`  correction issue draft: ${path}`);
      else console.warn('  correction issue draft skipped: missing family id or https source URL');
    }
  } else if ((queue || issueDir) && !report.review.required) {
    console.log('  review queue: not required (no substantive clause changes)');
  }

  console.log(formatReportSummary(report));
  if (jsonPath) console.log(`  json: ${resolve(jsonPath)}`);
  if (rssPath) console.log(`  rss: ${resolve(rssPath)}`);
  return 0;
}

export async function licenseDiffCommand(args: string[]): Promise<number> {
  const [subcommand, ...rest] = args;
  if (subcommand === 'diff') {
    const before = flagValue(rest, '--before');
    const after = flagValue(rest, '--after');
    if (!before || !after) {
      return inputError(
        'usage: license-diff diff --before <file|https-url|evidence:id> --after <file|https-url|evidence:id> [--source <sourceId>] [--json <file>] [--rss <file>] [--queue] [--save] [--issue-dir <dir>]',
      );
    }
    const sourceId = flagValue(rest, '--source') ?? null;
    const result = await diffLicenseSpecs(before, after, { sourceId });
    return emitResult(result, { rest, sourceId });
  }
  if (subcommand === 'source') {
    const sourceId = flagValue(rest, '--source');
    if (!sourceId) {
      return inputError(
        'usage: license-diff source --source <sourceId> [--json <file>] [--rss <file>] [--queue] [--save] [--issue-dir <dir>]',
      );
    }
    const result = await diffLicenseSource(sourceId);
    return emitResult(result, { rest, sourceId });
  }
  if (subcommand === 'backtest') {
    const casesPath = flagValue(rest, '--cases');
    const jsonPath = flagValue(rest, '--json');
    const result = await runLicenseDiffBacktest({ casesPath });
    if (jsonPath) await writeJson(resolve(jsonPath), result);
    console.log(
      `license-diff backtest: ${result.passed}/${result.total} passed · dimension mapping ${result.dimensionPassed}/${result.dimensionCases} (${(result.dimensionPassRate * 100).toFixed(1)}%) · false-positive cases ${result.falsePositiveCases} (${(result.falsePositiveRate * 100).toFixed(1)}%) · legal-conclusion leaks ${result.legalConclusionViolations}`,
    );
    for (const row of result.results.filter((item) => !item.passed)) {
      console.log(`  FAIL ${row.id}: ${row.errors.join('; ')}`);
    }
    if (jsonPath) console.log(`  json: ${resolve(jsonPath)}`);
    return result.failed === 0 && result.legalConclusionViolations === 0 ? 0 : 1;
  }
  return inputError(
    'usage: license-diff <diff|source|backtest> ...\n' +
      '  diff     --before <file|https-url|evidence:id> --after <file|https-url|evidence:id> [--source <sourceId>]\n' +
      '  source   --source <sourceId>   (licenseHistory[0] → licenseUrl)\n' +
      '  backtest [--cases <file>] [--json <file>]',
  );
}
