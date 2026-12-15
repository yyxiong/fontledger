import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { metrics, normalize, validate } from './commands.js';
import { applyCorrection, parseCorrectionIssue } from './correction.js';
import {
  ALL_DIMENSIONS,
  buildLicenseDiffReport,
  detectLicenseMarkers,
  diffLicenseTexts,
  normalizeLicenseText,
  renderLicenseDiffRss,
  splitLicenseParagraphs,
  splitLicenseSentences,
  type ConflictRef,
} from './license-diff-core.js';
import {
  LicenseDiffReportSchema,
  LicenseDiffReviewQueueItemSchema,
  LicenseDiffReviewQueueSchema,
  type LicenseDiffReport,
} from './license-diff-schema.js';
import {
  LicenseDiffInputError,
  applyLicenseDiffSummaries,
  attachReviewQueueToConflicts,
  buildReviewQueueItem,
  detectLegalConclusionLeaks,
  diffLicenseSource,
  diffLicenseSpecs,
  licenseDiffCommand,
  loadLicenseInputFromSpec,
  matchConflictRefs,
  persistDiffRecord,
  readReviewQueue,
  renderCorrectionIssueMarkdown,
  reviewQueuePath,
  runLicenseDiffBacktest,
  upsertReviewQueueItem,
} from './license-diff.js';
import { getDataDir, setDataDir, sha256, stableStringify, writeJson } from './util.js';

const COMMIT = '9710da1eacb3be272583c3224dcb70f9da6eadbb';
const BEFORE_TEXT =
  'Copyright 2024 Example Foundry\n\nPermission is granted to use the font.\nThe font may not be sold by itself.\n';
const AFTER_TEXT =
  'Copyright 2025 Example Foundry\n\nPermission is granted to use the font.\nThe font may not be sold by itself, and may not be embedded in mobile apps.\n';
const BEFORE_HASH = sha256(BEFORE_TEXT);
const AFTER_HASH = sha256(AFTER_TEXT);

function inputSummary(label: string, text: string, url: string | null = null) {
  return {
    source: 'file' as const,
    label,
    url,
    evidenceId: null,
    version: null,
    retrievedAt: '2026-12-01T00:00:00.000Z',
    contentHash: sha256(text),
    normalizedHash: sha256(normalizeLicenseText(text)),
    byteLength: Buffer.byteLength(text, 'utf8'),
  };
}

function buildReport(overrides: {
  source?: {
    id: string;
    name: string;
    familyId: string | null;
    familyName: string | null;
    versionId: string | null;
  } | null;
  conflictRefs?: ConflictRef[];
} = {}): LicenseDiffReport {
  return buildLicenseDiffReport({
    before: inputSummary('before', BEFORE_TEXT, 'https://example.com/archive/OFL.txt'),
    after: inputSummary('after', AFTER_TEXT, 'https://example.com/current/OFL.txt'),
    beforeText: BEFORE_TEXT,
    afterText: AFTER_TEXT,
    source: overrides.source ?? null,
    conflictRefs: overrides.conflictRefs ?? [],
  });
}

describe('license diff core (EXT-02)', () => {
  it('normalizes whitespace and detects formatting-only changes', () => {
    expect(normalizeLicenseText('\uFEFFA  \r\n\r\n\r\nB \r\n')).toBe('A\n\nB\n');
    const core = diffLicenseTexts('Permission   is granted.\r\n', 'Permission is granted.\n');
    expect(core.identical).toBe(false);
    expect(core.formattingOnly).toBe(true);
    expect(core.summary.substantiveChanges).toBe(false);
    expect(core.changes).toHaveLength(0);
    expect(core.affectedDimensions).toEqual([]);
  });

  it('splits paragraphs and sentences at clause boundaries without breaking abbreviations', () => {
    const paragraphs = splitLicenseParagraphs(
      '1. First clause.\n2. Second clause.\n\nOther paragraph.\n',
    );
    expect(paragraphs).toEqual(['1. First clause.', '2. Second clause.', 'Other paragraph.']);
    const sentences = splitLicenseSentences(
      'This license applies, e.g. to fonts. You may not sell the font by itself.',
    );
    expect(sentences).toHaveLength(2);
    expect(sentences[0]).toContain('e.g. to fonts');
  });

  it('labels added restrictions and maps affected dimensions without legal conclusions', () => {
    const core = diffLicenseTexts(BEFORE_TEXT, AFTER_TEXT);
    expect(core.changeTypes).toContain('restriction_added');
    expect(core.changeTypes).toContain('embedding_changed');
    expect(core.changeTypes).toContain('copyright_notice_changed');
    expect(core.changeTypes).toContain('attribution_changed');
    expect(core.affectedDimensions).toContain('mobile_app');
    expect(core.affectedDimensions).toContain('redistribution');
    expect(core.summary.substantiveChanges).toBe(true);
    expect(core.summary.changedClauses).toBeGreaterThan(0);
    expect(core.summary.textSimilarity).toBeGreaterThan(0.5);
  });

  it('detects license replacement from disjoint license markers', () => {
    expect(detectLicenseMarkers('MIT License\nPermission is hereby granted, free of charge.')).toContain('MIT');
    const core = diffLicenseTexts(
      'MIT License\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software.\n',
      'Apache License\n\nLicensed under the Apache License, Version 2.0.\n',
    );
    expect(core.changeTypes).toContain('license_replaced');
    expect(core.affectedDimensions).toEqual([...ALL_DIMENSIONS]);
  });

  it('produces a schema-valid factual report and RSS with wording gate pending', () => {
    const report = buildReport();
    const parsed = LicenseDiffReportSchema.safeParse(report);
    expect(parsed.success).toBe(true);
    expect(report.wordingGate).toEqual({
      status: 'pending_legal_review',
      externalExplanatoryCopy: null,
      mode: 'text_change_and_dimensions_only',
    });
    expect(report.display.mode).toBe('text_change_and_dimensions_only');
    expect(report.display.clauses.length).toBe(report.summary.changedClauses);
    expect(report.review.required).toBe(true);
    expect(detectLegalConclusionLeaks(report)).toEqual([]);

    const rss = renderLicenseDiffRss(report, {
      feedUrl: 'https://example.com/feed.xml',
      publishedAt: '2026-12-12T00:00:00.000Z',
    });
    expect(rss).toBe(
      renderLicenseDiffRss(report, {
        feedUrl: 'https://example.com/feed.xml',
        publishedAt: '2026-12-12T00:00:00.000Z',
      }),
    );
    expect(rss).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(rss).toContain(`<guid isPermaLink="false">${report.id}</guid>`);
    expect(rss).toContain('<category>restriction_added,');
    expect(rss).toContain('No legal conclusion.');
    expect(rss.endsWith('</rss>\n')).toBe(true);
  });

  it('flags legal-conclusion wording leaks when wording gate or generated copy is violated', () => {
    const report = buildReport();
    const leaked = {
      ...report,
      wordingGate: {
        ...report.wordingGate,
        externalExplanatoryCopy: 'You can use this font commercially.' as unknown as null,
      },
      review: {
        ...report.review,
        reasons: ['you can use this font'],
      },
    } as unknown as LicenseDiffReport;
    const leaks = detectLegalConclusionLeaks(leaked);
    expect(leaks.some((item) => item.includes('external explanatory copy'))).toBe(true);
    expect(leaks.some((item) => item.includes('you'))).toBe(true);
  });
});

describe('license diff IO, queue and correction linkage', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-ld-'));
    setDataDir(temp);
  });

  afterEach(async () => {
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  async function seedSourceWithConflict(): Promise<void> {
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'src_test',
        name: 'Test Sans',
        type: 'official_repository',
        licenseUrl: 'https://example.com/current/OFL.txt',
        licenseHistory: ['https://example.com/archive/OFL.txt'],
        version: '1.0',
        tags: [],
      },
    ]);
    await writeJson(join(temp, 'changes', 'conflicts.json'), [
      {
        sourceId: 'src_test',
        versionId: 'ver_def456',
        familyId: 'fam_abc123',
        familyName: 'Test Sans',
        type: 'license_revision',
        note: 'License revision differs.',
        evidenceIds: ['ev_a', 'ev_b'],
        hashes: [BEFORE_HASH, AFTER_HASH].sort(),
      },
    ]);
  }

  it('resolves evidence specs from the provided dataDir instead of the global one', async () => {
    const other = await mkdtemp(join(tmpdir(), 'fontledger-ld-other-'));
    try {
      await writeJson(join(other, 'evidence', 'ev_other.json'), {
        id: 'ev_other',
        sourceId: 'src_other',
        sourceType: 'license_file',
        sourceUrl: 'https://example.com/other/OFL.txt',
        contentHash: BEFORE_HASH,
        retrievedAt: '2026-12-01T00:00:00.000Z',
        verifiedAt: null,
        verificationStatus: 'community_submitted',
        textStorage: 'external_only',
        rights: 'third-party-original',
      });
      const fetchText = async (url: string) => ({
        text: BEFORE_TEXT,
        finalUrl: url,
        sha256: BEFORE_HASH,
        fetchedAt: '2026-12-02T00:00:00.000Z',
      });
      const loaded = await loadLicenseInputFromSpec('evidence:ev_other', {
        dataDir: other,
        fetchText,
      });
      expect(loaded.summary.evidenceId).toBe('ev_other');
      const currentPath = join(temp, 'current.txt');
      await writeFile(currentPath, AFTER_TEXT, 'utf8');
      const diff = await diffLicenseSpecs('evidence:ev_other', currentPath, {
        dataDir: other,
        fetchText,
      });
      expect(diff.report.before.evidenceId).toBe('ev_other');
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it('builds correction drafts only from public after/before URLs', () => {
    const makeReport = (beforeUrl: string | null, afterUrl: string | null) =>
      buildLicenseDiffReport({
        before: inputSummary('before', BEFORE_TEXT, beforeUrl),
        after: inputSummary('after', AFTER_TEXT, afterUrl),
        beforeText: BEFORE_TEXT,
        afterText: AFTER_TEXT,
        source: {
          id: 'src_test',
          name: 'Test Sans',
          familyId: 'fam_abc123',
          familyName: 'Test Sans',
          versionId: 'ver_def456',
        },
      });
    const noAfter = buildReviewQueueItem(makeReport('https://example.com/archive/OFL.txt', null));
    expect(noAfter.correctionDraft).toBeNull();
    const privateAfter = buildReviewQueueItem(
      makeReport('https://example.com/archive/OFL.txt', 'https://127.0.0.1/OFL.txt'),
    );
    expect(privateAfter.correctionDraft).toBeNull();
    const both = buildReviewQueueItem(
      makeReport('https://example.com/archive/OFL.txt', 'https://example.com/current/OFL.txt'),
    );
    expect(both.correctionDraft).toMatchObject({
      sourceUrl: 'https://example.com/current/OFL.txt',
      currentEvidenceUrl: 'https://example.com/archive/OFL.txt',
      expectedSha256: sha256(AFTER_TEXT),
    });
    const noBefore = buildReviewQueueItem(makeReport(null, 'https://example.com/current/OFL.txt'));
    expect(noBefore.correctionDraft).toMatchObject({
      sourceUrl: 'https://example.com/current/OFL.txt',
      currentEvidenceUrl: null,
      expectedSha256: sha256(AFTER_TEXT),
    });
  });

  it('loads file, URL and evidence inputs and rejects invalid specs', async () => {
    const filePath = join(temp, 'OFL.txt');
    await writeFile(filePath, BEFORE_TEXT, 'utf8');
    const fileLoaded = await loadLicenseInputFromSpec(filePath);
    expect(fileLoaded.summary.source).toBe('file');
    expect(fileLoaded.summary.contentHash).toBe(BEFORE_HASH);
    expect(fileLoaded.text).toBe(BEFORE_TEXT);

    const calls: string[] = [];
    const fetched = await loadLicenseInputFromSpec('https://example.com/OFL.txt', {
      fetchText: async (url) => {
        calls.push(url);
        return {
          text: AFTER_TEXT,
          finalUrl: url,
          sha256: AFTER_HASH,
          fetchedAt: '2026-12-02T00:00:00.000Z',
        };
      },
    });
    expect(calls).toEqual(['https://example.com/OFL.txt']);
    expect(fetched.summary.source).toBe('url');
    expect(fetched.summary.contentHash).toBe(AFTER_HASH);

    await writeJson(join(temp, 'evidence', 'ev_test.json'), {
      id: 'ev_test',
      sourceId: 'src_test',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/archive/OFL.txt',
      contentHash: BEFORE_HASH,
      retrievedAt: '2026-12-01T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
    const evidenceLoaded = await loadLicenseInputFromSpec('evidence:ev_test', {
      fetchText: async (url) => ({
        text: AFTER_TEXT,
        finalUrl: url,
        sha256: AFTER_HASH,
        fetchedAt: '2026-12-02T00:00:00.000Z',
      }),
    });
    expect(evidenceLoaded.summary.source).toBe('evidence');
    expect(evidenceLoaded.summary.evidenceId).toBe('ev_test');
    expect(evidenceLoaded.warnings[0]).toContain('content hash changed');

    await expect(loadLicenseInputFromSpec('evidence:missing')).rejects.toBeInstanceOf(
      LicenseDiffInputError,
    );
    await expect(loadLicenseInputFromSpec(join(temp, 'missing.txt'))).rejects.toMatchObject({
      exitCode: 2,
    });
  });

  it('diffs a source history URL against the current URL and matches the conflict record', async () => {
    await seedSourceWithConflict();
    const texts: Record<string, string> = {
      'https://example.com/archive/OFL.txt': BEFORE_TEXT,
      'https://example.com/current/OFL.txt': AFTER_TEXT,
    };
    const result = await diffLicenseSource('src_test', {
      fetchText: async (url) => ({
        text: texts[url],
        finalUrl: url,
        sha256: sha256(texts[url]),
        fetchedAt: '2026-12-02T00:00:00.000Z',
      }),
    });
    expect(result.report.source).toMatchObject({
      id: 'src_test',
      familyId: 'fam_abc123',
      familyName: 'Test Sans',
      versionId: 'ver_def456',
    });
    expect(result.report.conflictRefs).toHaveLength(1);
    expect(result.report.conflictRefs[0]).toMatchObject({
      sourceId: 'src_test',
      type: 'license_revision',
    });
    expect(result.report.review.reasons).toContain('matches_conflict_record');
    expect(await matchConflictRefs(BEFORE_HASH, AFTER_HASH, 'other-src')).toEqual([]);
    expect(await matchConflictRefs(BEFORE_HASH, AFTER_HASH, 'src_test')).toHaveLength(1);
    await expect(diffLicenseSource('missing')).rejects.toBeInstanceOf(LicenseDiffInputError);
    await expect(
      diffLicenseSpecs('https://example.com/archive/OFL.txt', 'https://example.com/current/OFL.txt', {
        sourceId: 'missing',
        fetchText: async (url) => ({
          text: texts[url],
          finalUrl: url,
          sha256: sha256(texts[url]),
          fetchedAt: '2026-12-02T00:00:00.000Z',
        }),
      }),
    ).rejects.toBeInstanceOf(LicenseDiffInputError);
  });

  it('queues substantive diffs deterministically, drafts DIF-12 manual-review issues, and links conflicts', async () => {
    await seedSourceWithConflict();
    const report = buildReport({
      source: {
        id: 'src_test',
        name: 'Test Sans',
        familyId: 'fam_abc123',
        familyName: 'Test Sans',
        versionId: 'ver_def456',
      },
      conflictRefs: [
        {
          sourceId: 'src_test',
          versionId: 'ver_def456',
          familyId: 'fam_abc123',
          familyName: 'Test Sans',
          type: 'license_revision',
          note: 'License revision differs.',
        },
      ],
    });
    const item = buildReviewQueueItem(report, { detectedAt: '2026-12-12T00:00:00.000Z' });
    expect(LicenseDiffReviewQueueItemSchema.safeParse(item).success).toBe(true);
    expect(item.correctionDraft).toMatchObject({
      correctionType: 'license_text',
      familyId: 'fam_abc123',
      versionId: 'ver_def456',
      conflictType: 'license_revision',
    });
    expect(item.correctionDraft?.expectedText).not.toMatch(/you (can|cannot|may|must)/i);

    await persistDiffRecord(report);
    const record = JSON.parse(
      await readFile(join(temp, 'license-diffs', 'records', `${report.id}.json`), 'utf8'),
    );
    expect(LicenseDiffReportSchema.safeParse(record).success).toBe(true);

    const first = await upsertReviewQueueItem(item);
    expect(first.added).toBe(true);
    const queueRawA = await readFile(reviewQueuePath(), 'utf8');
    const second = await upsertReviewQueueItem(item);
    expect(second.added).toBe(false);
    expect(await readFile(reviewQueuePath(), 'utf8')).toBe(queueRawA);
    expect(LicenseDiffReviewQueueSchema.safeParse(await readReviewQueue()).success).toBe(true);

    const attached = await attachReviewQueueToConflicts(await readReviewQueue());
    expect(attached).toBe(1);
    const conflicts = JSON.parse(
      await readFile(join(temp, 'changes', 'conflicts.json'), 'utf8'),
    ) as Array<Record<string, unknown>>;
    expect(conflicts[0].licenseDiff).toMatchObject({
      queueItemId: item.id,
      diffId: report.id,
      wordingGate: 'pending_legal_review',
      formattingOnly: false,
    });

    const pure = applyLicenseDiffSummaries(
      [{ sourceId: 'src_test', hashes: [BEFORE_HASH, AFTER_HASH] }],
      [item],
    );
    expect(pure[0].licenseDiff?.diffId).toBe(report.id);

    const markdown = renderCorrectionIssueMarkdown(item);
    expect(markdown).toContain('### Correction type');
    expect(markdown).toContain('License text interpretation (manual review)');
    const issue = parseCorrectionIssue({
      number: 42,
      url: 'https://github.com/yyxiong/fontledger/issues/42',
      title: 'License text correction',
      body: markdown,
      user: { login: 'backtest-bot' },
      created_at: '2026-12-12T00:00:00.000Z',
    });
    expect(issue).toMatchObject({
      correctionType: 'license_text',
      familyId: 'fam_abc123',
      versionId: 'ver_def456',
      conflictType: 'license_revision',
      conflictNote: 'License revision differs.',
      sourceUrl: 'https://example.com/current/OFL.txt',
    });
    const issueFile = join(temp, 'issue.json');
    await writeJson(issueFile, {
      number: 42,
      url: 'https://github.com/yyxiong/fontledger/issues/42',
      title: 'License text correction',
      body: markdown,
      user: { login: 'backtest-bot' },
      created_at: '2026-12-12T00:00:00.000Z',
    });
    const correction = await applyCorrection({ issueFile, dryRun: true });
    expect(correction.status).toBe('manual_review');
  });

  it('keeps reviewed queue items unchanged on re-upsert', async () => {
    await seedSourceWithConflict();
    const report = buildReport({
      source: {
        id: 'src_test',
        name: 'Test Sans',
        familyId: 'fam_abc123',
        familyName: 'Test Sans',
        versionId: 'ver_def456',
      },
    });
    const item = buildReviewQueueItem(report, { detectedAt: '2026-12-12T00:00:00.000Z' });
    await writeJson(reviewQueuePath(), [{ ...item, status: 'in_review' }]);
    const result = await upsertReviewQueueItem(item);
    expect(result.skipped).toBe(true);
    const queue = await readReviewQueue();
    expect(queue).toEqual([{ ...item, status: 'in_review' }]);
  });

  it('reattaches queue diff summaries during normalize and validates references', async () => {
    await writeJson(join(temp, 'manifest.json'), {
      schemaVersion: '1.0',
      pipelineVersion: '0.1.0',
      lastCleanedAt: null,
      metrics: { d1SourceTraceability: 1, d2VersionBinding: 1 },
      sourcesPinned: 0,
      records: {},
    });
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'src_test',
        name: 'Test Sans',
        type: 'official_repository',
        licenseUrl: 'https://example.com/current/OFL.txt',
        licenseHistory: ['https://example.com/archive/OFL.txt'],
        tags: [],
      },
    ]);
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_test',
        sourceId: 'src_test',
        name: 'Test Sans',
        licenseUrl: 'https://example.com/current/OFL.txt',
        repositoryCommit: COMMIT,
        expectedLicense: 'OFL-1.1',
        conflict: { type: 'license_revision', materiality: 'substantive', note: 'License revision differs.' },
        evidenceIds: ['ev_before', 'ev_after'],
        discoveredAt: '2026-12-03T00:00:00.000Z',
      },
    ]);
    await writeJson(join(temp, 'evidence', 'ev_before.json'), {
      id: 'ev_before',
      sourceId: 'src_test',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/archive/OFL.txt',
      contentHash: BEFORE_HASH,
      retrievedAt: '2026-12-01T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
    await writeJson(join(temp, 'evidence', 'ev_after.json'), {
      id: 'ev_after',
      sourceId: 'src_test',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/current/OFL.txt',
      contentHash: AFTER_HASH,
      retrievedAt: '2026-12-02T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });

    await normalize();
    const firstConflicts = JSON.parse(
      await readFile(join(temp, 'changes', 'conflicts.json'), 'utf8'),
    ) as Array<{
      sourceId: string;
      versionId: string;
      familyId: string;
      familyName: string;
      type: ConflictRef['type'];
      note: string;
      hashes: string[];
    }>;
    expect(firstConflicts).toHaveLength(1);
    expect(firstConflicts[0].hashes).toEqual([BEFORE_HASH, AFTER_HASH].sort());

    const conflict = firstConflicts[0];
    const report = buildReport({
      source: {
        id: conflict.sourceId,
        name: conflict.familyName,
        familyId: conflict.familyId,
        familyName: conflict.familyName,
        versionId: conflict.versionId,
      },
      conflictRefs: [conflict],
    });
    const item = buildReviewQueueItem(report, { detectedAt: '2026-12-12T00:00:00.000Z' });
    await persistDiffRecord(report);
    await upsertReviewQueueItem(item);
    await attachReviewQueueToConflicts(await readReviewQueue());

    await normalize();
    const secondConflicts = JSON.parse(
      await readFile(join(temp, 'changes', 'conflicts.json'), 'utf8'),
    ) as Array<Record<string, unknown>>;
    expect(secondConflicts[0].licenseDiff).toMatchObject({
      queueItemId: item.id,
      diffId: report.id,
    });

    await metrics();
    const ok = await validate();
    expect(ok.errors).toEqual([]);

    const broken = secondConflicts.map((row) => ({
      ...row,
      licenseDiff: {
        ...(row.licenseDiff as Record<string, unknown>),
        diffId: 'diff_0000000000000000',
      },
    }));
    await writeJson(join(temp, 'changes', 'conflicts.json'), broken);
    const invalid = await validate();
    expect(
      invalid.errors.some((error) => error.includes('licenseDiff references unknown diff')),
    ).toBe(true);

    const tamperedQueue = await readReviewQueue();
    tamperedQueue[0] = { ...tamperedQueue[0], diffId: 'diff_ffffffffffffffff' };
    await writeJson(reviewQueuePath(), tamperedQueue);
    const invalidQueue = await validate();
    expect(invalidQueue.errors.some((error) => error.includes('unknown diffId'))).toBe(true);
    expect(stableStringify(await readReviewQueue())).not.toBe('');
  });
});

describe('license diff CLI and backtest', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-ld-cli-'));
    setDataDir(temp);
  });

  afterEach(async () => {
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  it('writes JSON/RSS reports through the CLI and returns input errors as exit code 2', async () => {
    const beforePath = join(temp, 'before.txt');
    const afterPath = join(temp, 'after.txt');
    await writeFile(beforePath, BEFORE_TEXT, 'utf8');
    await writeFile(afterPath, AFTER_TEXT, 'utf8');
    const jsonPath = join(temp, 'out', 'diff.json');
    const rssPath = join(temp, 'out', 'diff.xml');
    const code = await licenseDiffCommand([
      'diff',
      '--before',
      beforePath,
      '--after',
      afterPath,
      '--json',
      jsonPath,
      '--rss',
      rssPath,
      '--published-at',
      '2026-12-12T00:00:00.000Z',
    ]);
    expect(code).toBe(0);
    const report = JSON.parse(await readFile(jsonPath, 'utf8'));
    expect(LicenseDiffReportSchema.safeParse(report).success).toBe(true);
    expect(await readFile(rssPath, 'utf8')).toContain('<rss version="2.0">');

    await expect(licenseDiffCommand(['diff'])).rejects.toMatchObject({ exitCode: 2 });
    await expect(licenseDiffCommand(['unknown'])).rejects.toMatchObject({ exitCode: 2 });
  });

  it('runs the backtest cases and reports dimension accuracy, false positives and legal leaks', async () => {
    const result = await runLicenseDiffBacktest({
      casesPath: resolve('evaluation/license-diff/cases.json'),
    });
    expect(result.total).toBe(12);
    expect(result.failed).toBe(0);
    expect(result.dimensionCases).toBe(12);
    expect(result.dimensionPassRate).toBe(1);
    expect(result.falsePositiveRate).toBe(0);
    expect(result.legalConclusionViolations).toBe(0);

    const goodCode = await licenseDiffCommand([
      'backtest',
      '--cases',
      resolve('evaluation/license-diff/cases.json'),
      '--json',
      join(temp, 'backtest.json'),
    ]);
    expect(goodCode).toBe(0);

    const failingPath = join(temp, 'failing-cases.json');
    await writeJson(failingPath, [
      {
        id: 'wrong-dimension',
        before: { text: 'Permission is granted to use the font.\n' },
        after: { text: 'Permission is granted to use the font.\nThe font may not be embedded in mobile apps.\n' },
        expected: { affectedDimensions: ['logo_branding'] },
      },
    ]);
    const failing = await runLicenseDiffBacktest({ casesPath: failingPath });
    expect(failing.failed).toBe(1);
    expect(failing.falsePositiveCases).toBe(1);
    expect(failing.falsePositiveRate).toBe(1);
    const failCode = await licenseDiffCommand(['backtest', '--cases', failingPath]);
    expect(failCode).toBe(1);

    const unexpectedPath = join(temp, 'unexpected-change-type.json');
    await writeJson(unexpectedPath, [
      {
        id: 'unexpected-change-type',
        before: { text: 'Permission is granted to use the font.\n' },
        after: {
          text: 'Permission is granted to use the font.\nThe font may not be embedded in mobile apps.\n',
        },
        expected: { changeTypes: ['restriction_added'] },
      },
    ]);
    const unexpected = await runLicenseDiffBacktest({ casesPath: unexpectedPath });
    expect(unexpected.failed).toBe(1);
    expect(unexpected.results[0].errors).toContain('unexpected changeType embedding_changed');
  });
});
