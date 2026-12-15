import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { normalize } from './commands.js';
import { candidateFamilyId, candidateVersionId } from './identity.js';
import {
  REVIEW_HISTORY_DIR,
  buildCorrectionOutcomeEvent,
  buildReviewEvents,
  buildSourceMappings,
  containsPii,
  isPublicReviewUrl,
  listReviewEvents,
  reconcileReviewHistory,
  recordReviewEvent,
  redactPii,
  validateReviewEvent,
} from './review-history.js';
import type { Candidate, Correction, Evidence, Family, ReviewEvent, Version } from './types.js';
import { getDataDir, readJson, setDataDir, sha256, writeJson } from './util.js';

const COMMIT = 'a'.repeat(40);
const HASH_A = sha256('license text a');
const HASH_B = sha256('license text b');
const issueUrl = 'https://github.com/yyxiong/fontledger/issues/42';

function baseCandidate(): Candidate {
  return {
    id: 'cand_demo',
    sourceId: 'src_demo',
    name: 'Demo Sans',
    licenseUrl: 'https://raw.githubusercontent.com/example/fonts/main/OFL.txt',
    repositoryCommit: COMMIT,
    expectedLicense: 'OFL-1.1',
    tags: [],
    status: 'confirmed',
    discoveredAt: '2026-01-01T00:00:00.000Z',
    evidenceIds: ['ev_a'],
    version: null,
  };
}

function baseFamily(): Family {
  const candidate = baseCandidate();
  return {
    id: candidateFamilyId(candidate),
    name: candidate.name,
    normalizedName: 'demo sans',
    tier: 'deep',
    rights: 'own-cc0',
    aliases: [],
    tags: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function baseVersion(familyId: string): Version {
  const candidate = baseCandidate();
  return {
    id: candidateVersionId(candidate),
    fontFamilyId: familyId,
    version: null,
    repositoryCommit: COMMIT,
    commitDate: '2026-01-05T00:00:00.000Z',
    sourceType: 'official_repository',
    verificationStatus: 'conflicting',
    conflict: { type: 'source_mismatch', materiality: 'substantive', note: 'Two official texts differ.' },
    evidenceIds: ['ev_a', 'ev_b'],
    createdAt: '2026-01-02T00:00:00.000Z',
  };
}

function baseEvidence(overrides: Partial<Evidence> = {}): Evidence {
  return {
    id: 'ev_a',
    sourceId: 'src_demo',
    sourceType: 'license_file',
    sourceUrl: 'https://raw.githubusercontent.com/example/fonts/main/OFL.txt',
    contentHash: HASH_A,
    retrievedAt: '2026-01-03T00:00:00.000Z',
    verifiedAt: null,
    verificationStatus: 'community_submitted',
    textStorage: 'external_only',
    rights: 'third-party-original',
    fontVersionIds: [candidateVersionId(baseCandidate())],
    ...overrides,
  };
}

describe('review history helpers', () => {
  it('redacts emails and rejects unsafe or private URLs', () => {
    expect(redactPii('Contact alice@example.com for details')).toBe(
      'Contact [redacted-email] for details',
    );
    expect(containsPii({ nested: ['ok', 'bob@example.org'] })).toBe(true);
    expect(containsPii({ nested: ['ok', 'alice'] })).toBe(false);
    expect(isPublicReviewUrl(issueUrl)).toBe(true);
    expect(isPublicReviewUrl('http://github.com/yyxiong/fontledger/issues/42')).toBe(false);
    expect(isPublicReviewUrl('https://user:pass@github.com/yyxiong/fontledger/issues/42')).toBe(false);
    expect(isPublicReviewUrl('https://127.0.0.1/issue')).toBe(false);
    expect(isPublicReviewUrl('javascript:alert(1)')).toBe(false);
    for (const url of [
      'https://localhost./issue',
      'https://sub.localhost/issue',
      'https://service.internal/issue',
      'https://printer.local/issue',
      'https://0.0.0.0/issue',
      'https://10.0.0.1/issue',
      'https://100.64.0.1/issue',
      'https://169.254.169.254/issue',
      'https://172.16.0.1/issue',
      'https://192.168.1.1/issue',
      'https://192.0.2.1/issue',
      'https://198.18.0.1/issue',
      'https://224.0.0.1/issue',
      'https://[::1]/issue',
      'https://[::]/issue',
      'https://[::ffff:127.0.0.1]/issue',
      'https://[fc00::1]/issue',
      'https://[fe80::1]/issue',
      'https://[2001:db8::1]/issue',
      'https://[ff02::1]/issue',
    ]) {
      expect(isPublicReviewUrl(url), url).toBe(false);
    }
    expect(isPublicReviewUrl('https://github.com./yyxiong/fontledger/issues/42')).toBe(true);
    expect(isPublicReviewUrl('https://[2606:4700:4700::1111]/issue')).toBe(true);
  });

  it('does not invent a synthetic version binding when no Version record exists', () => {
    const family = baseFamily();
    const candidate = baseCandidate();
    const input = {
      families: [family],
      versions: [],
      candidates: [candidate],
      evidence: [baseEvidence({ fontVersionIds: [] })],
      pending: [
        {
          sourceId: candidate.sourceId,
          pinned: COMMIT,
          latest: 'b'.repeat(40),
          needsPin: false,
          detectedAt: '2026-01-06T00:00:00.000Z',
          url: 'https://api.github.com/repos/example/fonts/commits',
        },
      ],
    };
    expect(buildSourceMappings(input).get(candidate.sourceId)?.versionId).toBeNull();
    const pending = buildReviewEvents(input).find((event) => event.kind === 'pending_change');
    expect(pending?.versionId).toBeNull();
    expect(
      validateReviewEvent(pending, {
        familyIds: new Set([family.id]),
        versionIds: new Set(),
        evidenceIds: new Set(['ev_a']),
      }),
    ).toEqual([]);
  });

  it('reconciles generated events without deleting recorded outcomes or malformed files', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'fontledger-rev-'));
    const original = getDataDir();
    setDataDir(temp);
    try {
      const family = baseFamily();
      const version = baseVersion(family.id);
      const fresh = buildReviewEvents({
        families: [family],
        versions: [version],
        candidates: [baseCandidate()],
        evidence: [baseEvidence(), baseEvidence({ id: 'ev_b', contentHash: HASH_B })],
      });
      expect(fresh.every((event) => event.origin === 'generated')).toBe(true);
      const stale = {
        ...fresh[0],
        id: 'rev_1111111111111111',
        versionId: 'ver_removed',
        summary: 'Upstream version v0.1 recorded',
      };
      const legacyGenerated = {
        ...fresh[0],
        id: 'rev_2222222222222222',
        versionId: 'ver_removed',
        summary: 'Upstream version v0.2 recorded',
        origin: undefined,
      };
      const recorded = buildCorrectionOutcomeEvent({
        status: 'duplicate',
        issueNumber: 7,
        issueUrl,
        reason: 'already recorded',
      })!;
      const legacyRecorded = {
        ...recorded,
        id: 'rev_3333333333333333',
        summary: 'Community correction #8 closed as duplicate',
        origin: undefined,
      };
      const dir = join(temp, REVIEW_HISTORY_DIR);
      await writeJson(join(dir, `${stale.id}.json`), stale);
      await writeJson(join(dir, `${legacyGenerated.id}.json`), legacyGenerated);
      await writeJson(join(dir, `${recorded.id}.json`), recorded);
      await writeJson(join(dir, `${legacyRecorded.id}.json`), legacyRecorded);
      const malformedPath = join(dir, 'rev_broken.json');
      await writeFile(malformedPath, '{not json', 'utf8');

      await reconcileReviewHistory(fresh);
      const names = (await readdir(dir)).sort();
      expect(names).toContain(`${fresh[0].id}.json`);
      expect(names).not.toContain(`${stale.id}.json`);
      expect(names).not.toContain(`${legacyGenerated.id}.json`);
      expect(names).toContain(`${recorded.id}.json`);
      expect(names).toContain(`${legacyRecorded.id}.json`);
      expect(names).toContain('rev_broken.json');
    } finally {
      setDataDir(original);
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('builds append-only events from versions, conflicts, pending, drift, releases and corrections', () => {
    const family = baseFamily();
    const version = baseVersion(family.id);
    const candidate = baseCandidate();
    const correction: Correction = {
      id: 'corr_42',
      issueNumber: 42,
      issueUrl,
      submittedBy: 'alice',
      submittedAt: '2026-01-09T00:00:00.000Z',
      familyId: family.id,
      versionId: version.id,
      candidateId: candidate.id,
      correctionType: 'evidence_link',
      currentEvidenceUrl: null,
      sourceUrl: 'https://raw.githubusercontent.com/example/fonts/main/OFL-v2.txt',
      contentHash: HASH_B,
      expectedSha256: null,
      evidenceId: 'ev_b',
      status: 'applied',
      conflictAdded: false,
      conflict: null,
      expectedText: null,
      note: null,
      appliedAt: '2026-01-10T00:00:00.000Z',
    };
    const events = buildReviewEvents({
      families: [family],
      versions: [version],
      candidates: [candidate],
      evidence: [
        baseEvidence(),
        baseEvidence({ id: 'ev_b', contentHash: HASH_B }),
      ],
      conflicts: [
        {
          sourceId: 'src_demo',
          versionId: version.id,
          familyId: family.id,
          familyName: family.name,
          type: 'source_mismatch',
          note: 'Two texts differ; contact alice@example.com',
          evidenceIds: ['ev_a', 'ev_b'],
          hashes: [HASH_A, HASH_B],
        },
      ],
      pending: [
        {
          sourceId: 'src_demo',
          pinned: COMMIT,
          latest: 'b'.repeat(40),
          needsPin: false,
          detectedAt: '2026-01-06T00:00:00.000Z',
          url: 'https://api.github.com/repos/example/fonts/commits',
        },
      ],
      driftEvents: [
        {
          sourceId: 'src_demo',
          kind: 'license_hash',
          firstDetectedAt: '2026-01-07T00:00:00.000Z',
          lastSeenAt: '2026-01-07T00:00:00.000Z',
          resolvedAt: null,
        },
        {
          sourceId: 'src_demo',
          kind: 'commit',
          firstDetectedAt: '2026-01-04T00:00:00.000Z',
          lastSeenAt: '2026-01-08T00:00:00.000Z',
          resolvedAt: '2026-01-08T00:00:00.000Z',
        },
      ],
      releases: [
        {
          sourceId: 'src_demo',
          repo: 'example/fonts',
          lastSeenTag: 'v1.0.0',
          latestTag: 'v1.1.0',
          newRelease: true,
          checkedAt: '2026-01-08T12:00:00.000Z',
        },
      ],
      corrections: [correction],
    });

    const kinds = new Set(events.map((event) => event.kind));
    expect(kinds).toEqual(
      new Set(['version_record', 'conflict', 'pending_change', 'drift', 'release', 'correction']),
    );
    expect(JSON.stringify(events)).not.toContain('alice@example.com');
    expect(events.some((event) => event.summary.includes('[redacted-email]'))).toBe(true);

    const accepted = events.filter((event) => event.status === 'accepted');
    expect(accepted.length).toBeGreaterThanOrEqual(3);
    for (const event of accepted) {
      expect(event.evidenceIds.length > 0 || event.issueUrl || event.pullRequestUrl).toBe(true);
    }
    const correctionEvent = events.find((event) => event.kind === 'correction');
    expect(correctionEvent).toMatchObject({
      source: 'community',
      status: 'accepted',
      issueUrl,
      evidenceIds: ['ev_b'],
      reviewer: null,
    });
    const pendingChange = events.find((event) => event.kind === 'pending_change');
    expect(pendingChange).toMatchObject({
      status: 'pending',
      versionId: version.id,
      source: 'upstream',
    });
    expect(events.filter((event) => event.kind === 'drift').map((event) => event.status).sort()).toEqual([
      'accepted',
      'pending',
    ]);

    for (const event of events) {
      expect(validateReviewEvent(event, {
        familyIds: new Set([family.id]),
        versionIds: new Set([version.id]),
        evidenceIds: new Set(['ev_a', 'ev_b']),
      })).toEqual([]);
    }

    // Deterministic IDs and ordering for identical input.
    expect(buildReviewEvents({
      families: [family],
      versions: [version],
      candidates: [candidate],
      evidence: [baseEvidence(), baseEvidence({ id: 'ev_b', contentHash: HASH_B })],
      corrections: [correction],
    }).map((event) => event.id)).toEqual(
      buildReviewEvents({
        families: [family],
        versions: [version],
        candidates: [candidate],
        evidence: [baseEvidence(), baseEvidence({ id: 'ev_b', contentHash: HASH_B })],
        corrections: [correction],
      }).map((event) => event.id),
    );
  });

  it('skips unmapped pending/drift/release sources without touching other events', () => {
    const family = baseFamily();
    const version = baseVersion(family.id);
    const events = buildReviewEvents({
      families: [family],
      versions: [version],
      evidence: [baseEvidence()],
      pending: [
        {
          sourceId: 'unknown-source',
          pinned: COMMIT,
          latest: COMMIT,
          needsPin: false,
          detectedAt: '2026-01-06T00:00:00.000Z',
          url: 'https://api.github.com/repos/example/fonts/commits',
        },
      ],
    });
    expect(events.map((event) => event.kind)).toEqual(['version_record']);
  });
});

describe('correction outcome events', () => {
  it('records rejected and manual-review outcomes without PII or unsafe links', () => {
    const rejected = buildCorrectionOutcomeEvent({
      status: 'rejected',
      issueNumber: 99,
      issueUrl: 'http://insecure.example/issues/99',
      familyId: 'fam_0123456789abcdef',
      versionId: null,
      submittedAt: '2026-01-11T00:00:00.000Z',
      reason: 'Source not reachable; contact bob@example.com',
    });
    expect(rejected).toMatchObject({
      familyId: 'fam_0123456789abcdef',
      source: 'community',
      kind: 'correction',
      status: 'rejected',
      issueUrl: null,
      date: '2026-01-11T00:00:00.000Z',
    });
    expect(rejected?.reason).toContain('[redacted-email]');
    expect(containsPii(rejected)).toBe(false);
    expect(rejected?.summary).toContain('rejected');

    const manual = buildCorrectionOutcomeEvent({
      status: 'manual_review',
      issueNumber: 100,
      issueUrl,
      familyId: null,
      reason: 'correction-type metadata is not auto-applied',
    });
    expect(manual).toMatchObject({ status: 'pending', issueUrl, familyId: null });
    expect(manual?.summary).toContain('requires manual review');

    const duplicate = buildCorrectionOutcomeEvent({
      status: 'duplicate',
      issueNumber: 101,
      issueUrl,
      reason: 'evidence content is already linked to this candidate',
    });
    expect(duplicate?.status).toBe('rejected');
    expect(duplicate?.summary).toContain('duplicate');
    expect(buildCorrectionOutcomeEvent({ status: 'rejected', issueNumber: 0, issueUrl })).toBeNull();
  });
});

describe('validateReviewEvent', () => {
  const base: ReviewEvent = {
    id: 'rev_0123456789abcdef',
    familyId: 'fam_0123456789abcdef',
    versionId: 'ver_0123456789abcdef',
    date: '2026-01-10T00:00:00.000Z',
    source: 'upstream',
    kind: 'version_record',
    summary: 'Upstream version v1 recorded',
    status: 'accepted',
    evidenceIds: ['ev_a'],
    issueUrl: null,
    pullRequestUrl: null,
    reviewer: null,
    reason: null,
  };

  it('requires accepted events to trace to evidence, an issue or a pull request', () => {
    expect(validateReviewEvent(base)).toEqual([]);
    expect(validateReviewEvent({ ...base, evidenceIds: [] })).toEqual([
      'accepted event must trace to evidence, an issue or a pull request',
    ]);
    expect(validateReviewEvent({ ...base, evidenceIds: [], issueUrl })).toEqual([]);
    expect(
      validateReviewEvent({ ...base, evidenceIds: [], pullRequestUrl: 'https://github.com/yyxiong/fontledger/pull/5' }),
    ).toEqual([]);
  });

  it('requires a public reason for rejected events and rejects PII', () => {
    expect(validateReviewEvent({ ...base, status: 'rejected', evidenceIds: [] })).toEqual([
      'rejected event must include a public reason',
    ]);
    expect(
      validateReviewEvent({ ...base, status: 'rejected', evidenceIds: [], reason: 'Not verifiable' }),
    ).toEqual([]);
    expect(
      validateReviewEvent({ ...base, reviewer: 'alice@example.com' }).join('; '),
    ).toContain('personal information');
  });

  it('checks references and public URLs', () => {
    const refs = {
      familyIds: new Set(['fam_0123456789abcdef']),
      versionIds: new Set(['ver_0123456789abcdef']),
      evidenceIds: new Set(['ev_a']),
    };
    expect(validateReviewEvent(base, refs)).toEqual([]);
    expect(validateReviewEvent({ ...base, familyId: 'fam_ffffffffffffffff' }, refs)).toContain(
      'unknown familyId fam_ffffffffffffffff',
    );
    expect(validateReviewEvent({ ...base, versionId: 'ver_ffffffffffffffff' }, refs)).toContain(
      'unknown versionId ver_ffffffffffffffff',
    );
    expect(validateReviewEvent({ ...base, evidenceIds: ['ev_missing'] }, refs)).toContain(
      'unknown evidenceId ev_missing',
    );
    expect(
      validateReviewEvent({ ...base, issueUrl: 'http://example.com/issue' }, refs).join('; '),
    ).toContain('schema error');
    expect(
      validateReviewEvent(
        { ...base, issueUrl: 'https://user:pass@github.com/yyxiong/fontledger/issues/1' },
        refs,
      ),
    ).toContain('issueUrl is not a public https URL');
  });
});

describe('review history persistence', () => {
  let temp: string;
  let original: string;

  afterEach(async () => {
    setDataDir(original);
    if (temp) await rm(temp, { recursive: true, force: true });
  });

  it('normalize appends traceable review events for the current dataset', async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-rev-norm-'));
    setDataDir(temp);
    const candidate = { ...baseCandidate(), evidenceIds: ['ev_a', 'ev_b'] };
    const family = baseFamily();
    const version = baseVersion(family.id);
    await writeJson(join(temp, 'manifest.json'), {
      schemaVersion: '1.0',
      pipelineVersion: '0.1.0',
      lastCleanedAt: null,
      sourcesPinned: 1,
      records: {},
    });
    await writeJson(join(temp, 'imports', 'candidates.json'), [candidate]);
    await writeJson(join(temp, 'evidence', 'ev_a.json'), baseEvidence());
    await writeJson(join(temp, 'evidence', 'ev_b.json'), baseEvidence({
      id: 'ev_b',
      contentHash: HASH_B,
      fontVersionIds: undefined,
    }));
    await normalize();
    const dir = join(temp, 'history', 'reviews');
    const files = await readdir(dir);
    expect(files.length).toBeGreaterThanOrEqual(2);
    const events = await Promise.all(files.map((file) => readJson<ReviewEvent>(join(dir, file))));
    const versionEvent = events.find((event) => event.kind === 'version_record');
    const conflictEvent = events.find((event) => event.kind === 'conflict');
    expect(versionEvent).toMatchObject({
      familyId: version.fontFamilyId,
      versionId: version.id,
      status: 'accepted',
      source: 'upstream',
      evidenceIds: ['ev_a', 'ev_b'],
    });
    expect(conflictEvent).toMatchObject({
      familyId: version.fontFamilyId,
      versionId: version.id,
      status: 'pending',
    });
    for (const event of events) {
      expect(validateReviewEvent(event, {
        familyIds: new Set([family.id]),
        versionIds: new Set([version.id]),
        evidenceIds: new Set(['ev_a', 'ev_b']),
      })).toEqual([]);
    }
  });

  it('records deterministic event files and lists them sorted', async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-rev-'));
    setDataDir(temp);
    const first: ReviewEvent = {
      id: 'rev_1111111111111111',
      familyId: null,
      versionId: null,
      date: '2026-01-01T00:00:00.000Z',
      source: 'community',
      kind: 'correction',
      summary: 'Community correction #1 rejected',
      status: 'rejected',
      evidenceIds: [],
      issueUrl,
      pullRequestUrl: null,
      reviewer: null,
      reason: 'Public reason',
    };
    const second: ReviewEvent = { ...first, id: 'rev_0000000000000000' };
    await recordReviewEvent(first);
    await recordReviewEvent(second);
    await recordReviewEvent(null);
    const listed = await listReviewEvents();
    expect(listed.map((event) => event.id)).toEqual([
      'rev_0000000000000000',
      'rev_1111111111111111',
    ]);
  });
});
