import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { metrics, normalize, validate } from './commands.js';
import { applyCorrection, parseCorrectionIssue } from './correction.js';
import { listReviewEvents } from './review-history.js';
import { candidateFamilyId, candidateVersionId } from './identity.js';
import type { Candidate, Evidence } from './types.js';
import { getDataDir, readJson, setDataDir, sha256, writeJson } from './util.js';

const COMMIT = '9710da1eacb3be272583c3224dcb70f9da6eadbb';
const OLD_TEXT = 'OFL-1.1 old license text';
const NEW_TEXT = 'OFL-1.1 new license text';
const OLD_HASH = sha256(OLD_TEXT);
const NEW_HASH = sha256(NEW_TEXT);
const OLD_ID = `ev_${OLD_HASH.slice(0, 24)}`;
const OLD_URL = `https://raw.githubusercontent.com/example/fonts/${COMMIT}/OFL.txt`;
const NEW_URL = `https://raw.githubusercontent.com/example/fonts/${COMMIT}/OFL-v2.txt`;
const THIRD_TEXT = 'OFL-1.1 third license text';
const THIRD_URL = `https://raw.githubusercontent.com/example/fonts/${COMMIT}/OFL-v3.txt`;
const THIRD_HASH = sha256(THIRD_TEXT);
const THIRD_ID = `ev_${THIRD_HASH.slice(0, 24)}`;

function baseCandidate(overrides: Partial<Candidate> = {}): Candidate {
  const base: Candidate = {
    id: 'cand_test',
    sourceId: 'gf-test',
    name: 'Test Font',
    licenseUrl: OLD_URL,
    repositoryCommit: COMMIT,
    expectedLicense: 'OFL-1.1',
    tags: [],
    status: 'confirmed',
    discoveredAt: '2026-12-03T00:00:00.000Z',
    evidenceIds: [OLD_ID],
    version: null,
  };
  return { ...base, ...overrides, version: overrides.version ?? base.version };
}

function issueBody(overrides: {
  correctionType?: string;
  familyId?: string;
  versionId?: string;
  currentEvidenceUrl?: string;
  source?: string;
  expected?: string;
  sourceSha?: string;
  conflictType?: string;
  conflictNote?: string;
} = {}): string {
  const values = {
    correctionType: 'Evidence link or public license text (automated)',
    familyId: candidateFamilyId(baseCandidate()),
    versionId: candidateVersionId(baseCandidate()),
    currentEvidenceUrl: OLD_URL,
    source: NEW_URL,
    expected: 'The recorded source is newer; add the new revision.',
    sourceSha: '',
    conflictType: '',
    conflictNote: '',
    ...overrides,
  };
  return [
    '### Correction type',
    '',
    values.correctionType,
    '',
    '### Font family ID',
    '',
    values.familyId,
    '',
    '### Version ID (optional)',
    '',
    values.versionId,
    '',
    '### Current evidence URL',
    '',
    values.currentEvidenceUrl,
    '',
    '### Expected value and rationale',
    '',
    values.expected,
    '',
    '### Public source',
    '',
    values.source,
    '',
    '### Source SHA256 (optional)',
    '',
    values.sourceSha,
    '',
    '### Conflict type (only when sources differ)',
    '',
    values.conflictType,
    '',
    '### Conflict note (only when sources differ)',
    '',
    values.conflictNote,
    '',
    '### Confirmation',
    '',
    '- [X] I have not included confidential information or personal data.',
    '',
  ].join('\n');
}

function issuePayload(body: string, number = 42) {
  return {
    number,
    url: `https://github.com/yyxiong/fontledger/issues/${number}`,
    title: '[Correction] Test Font',
    body,
    author: { login: 'alice' },
    createdAt: '2026-12-14T00:00:00.000Z',
  };
}

describe('parseCorrectionIssue', () => {
  it('parses structured issue-form fields and normalizes labels', () => {
    const parsed = parseCorrectionIssue(issuePayload(issueBody()));
    expect(parsed.issueNumber).toBe(42);
    expect(parsed.submittedBy).toBe('alice');
    expect(parsed.correctionType).toBe('evidence_link');
    expect(parsed.familyId).toBe(candidateFamilyId(baseCandidate()));
    expect(parsed.versionId).toBe(candidateVersionId(baseCandidate()));
    expect(parsed.sourceUrl).toBe(NEW_URL);
    expect(parsed.currentEvidenceUrl).toBe(OLD_URL);
    expect(parsed.conflictType).toBeNull();
    expect(
      parseCorrectionIssue(issuePayload(issueBody({ correctionType: '' }))).correctionType,
    ).toBe('evidence_link');
  });

  it('rejects non-https sources and malformed ids', () => {
    expect(() =>
      parseCorrectionIssue(issuePayload(issueBody({ source: 'http://example.com/OFL.txt' }))),
    ).toThrow(/https/);
    expect(() =>
      parseCorrectionIssue(issuePayload(issueBody({ familyId: 'not-a-family' }))),
    ).toThrow(/family-id/);
  });

  it('maps manual correction types and conflict labels', () => {
    const parsed = parseCorrectionIssue(
      issuePayload(
        issueBody({
          correctionType: 'Usage rule or status (manual review)',
          conflictType: 'Same license, different revision',
          conflictNote: 'Copyright holder changed; OFL body unchanged.',
        }),
      ),
    );
    expect(parsed.correctionType).toBe('usage_rule');
    expect(parsed.conflictType).toBe('license_revision');
    expect(parsed.conflictNote).toContain('Copyright holder');
    expect(
      parseCorrectionIssue(
        issuePayload(issueBody({ conflictType: 'File-level term', conflictNote: 'Applies to one file.' })),
      ).conflictType,
    ).toBe('file_level');
  });

  it('normalizes empty responses, wrappers and webhook authors', () => {
    const parsed = parseCorrectionIssue(
      issuePayload(
        issueBody({
          versionId: '_No response_',
          currentEvidenceUrl: `\`${OLD_URL}\``,
          source: `<${NEW_URL}>`,
          sourceSha: 'A'.repeat(64),
          conflictType: '_No response_',
          conflictNote: '_No response_',
        }),
      ),
    );
    expect(parsed.versionId).toBeNull();
    expect(parsed.currentEvidenceUrl).toBe(OLD_URL);
    expect(parsed.sourceUrl).toBe(NEW_URL);
    expect(parsed.expectedSha256).toBe('a'.repeat(64));
    expect(parsed.conflictType).toBeNull();
    expect(parsed.conflictNote).toBeNull();

    const webhook = {
      ...issuePayload(issueBody()),
      author: undefined,
      user: { login: 'bob' },
    };
    expect(parseCorrectionIssue(webhook).submittedBy).toBe('bob');
  });

  it('rejects oversized body, expected text, conflict note and URL', () => {
    expect(() =>
      parseCorrectionIssue(issuePayload(`${issueBody()}\n${'x'.repeat(65 * 1024)}`)),
    ).toThrow(/too large/);
    expect(() =>
      parseCorrectionIssue(issuePayload(issueBody({ expected: 'x'.repeat(4001) }))),
    ).toThrow(/too long/);
    expect(() =>
      parseCorrectionIssue(
        issuePayload(
          issueBody({
            conflictType: 'Sources disagree',
            conflictNote: 'x'.repeat(501),
          }),
        ),
      ),
    ).toThrow(/too long/);
    expect(() =>
      parseCorrectionIssue(
        issuePayload(issueBody({ source: `https://example.com/${'a'.repeat(2048)}` })),
      ),
    ).toThrow(/too long/);
  });
});

describe('applyCorrection', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-corr-'));
    setDataDir(temp);
    const candidate = baseCandidate();
    const familyId = candidateFamilyId(candidate);
    const versionId = candidateVersionId(candidate);
    await writeJson(join(temp, 'manifest.json'), {
      schemaVersion: '1.0',
      pipelineVersion: '0.1.0',
      lastCleanedAt: null,
      sourcesPinned: 1,
      records: {},
    });
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'gf-test',
        name: 'Test Font',
        type: 'official_repository',
        licenseUrl: OLD_URL,
        tags: [],
      },
    ]);
    await writeJson(join(temp, 'imports', 'candidates.json'), [candidate]);
    await writeJson(join(temp, 'families', `${familyId}.json`), {
      id: familyId,
      name: candidate.name,
      normalizedName: 'test font',
      foundry: 'Example',
      aliases: [],
      tags: [],
      tier: 'deep',
      rights: 'own-cc0',
      createdAt: '2026-12-03T00:00:00.000Z',
      updatedAt: '2026-12-03T00:00:00.000Z',
    });
    await writeJson(join(temp, 'versions', `${versionId}.json`), {
      id: versionId,
      fontFamilyId: familyId,
      version: null,
      repositoryCommit: COMMIT,
      sourceType: 'official_repository',
      verificationStatus: 'needs_review',
      evidenceIds: [OLD_ID],
      createdAt: '2026-12-03T00:00:00.000Z',
    });
    const oldEvidence: Evidence = {
      id: OLD_ID,
      sourceId: candidate.sourceId,
      sourceType: 'license_file',
      sourceUrl: OLD_URL,
      contentHash: OLD_HASH,
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
      fontVersionIds: [],
      fontFileIds: [],
      licenseIds: [],
    };
    await writeJson(join(temp, 'evidence', `${OLD_ID}.json`), oldEvidence);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url === OLD_URL) {
          return new Response(OLD_TEXT, {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          });
        }
        if (url === NEW_URL) {
          return new Response(NEW_TEXT, {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          });
        }
        if (url === THIRD_URL) {
          return new Response(THIRD_TEXT, {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          });
        }
        return new Response('not found', { status: 404 });
      }),
    );
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  async function writeIssue(body: string, number = 42): Promise<string> {
    const path = join(temp, `issue-${number}.json`);
    await writeJson(path, issuePayload(body, number));
    return path;
  }

  async function candidateEvidenceIds(): Promise<string[]> {
    const [candidate] = await readJson<Candidate[]>(join(temp, 'imports', 'candidates.json'));
    return candidate.evidenceIds ?? [];
  }

  async function datasetFingerprint(root: string): Promise<string> {
    const rows: string[] = [];
    async function walk(dir: string, prefix: string): Promise<void> {
      const entries = await readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full, relative);
        } else if (entry.isFile()) {
          rows.push(`${relative}\0${sha256(await readFile(full, 'utf8'))}`);
        }
      }
    }
    await walk(root, '');
    return sha256(rows.join('\n'));
  }

  it('rejects a new hash without conflict metadata and writes nothing', async () => {
    const issueFile = await writeIssue(issueBody());
    const before = await readFile(join(temp, 'imports', 'candidates.json'), 'utf8');
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('rejected');
    expect(result.reason).toMatch(/conflict-type/);
    expect(await readFile(join(temp, 'imports', 'candidates.json'), 'utf8')).toBe(before);
    await expect(readdir(join(temp, 'corrections'))).rejects.toThrow();
    await expect(readFile(join(temp, 'evidence', `ev_${NEW_HASH.slice(0, 24)}.json`), 'utf8')).rejects.toThrow();
  });

  it('applies a conflicting revision with structured conflict metadata', async () => {
    const issueFile = await writeIssue(
      issueBody({
        conflictType: 'Same license, different revision',
        conflictNote: 'Copyright holder changed; OFL body unchanged.',
      }),
    );
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('applied');
    expect(result.conflictAdded).toBe(true);
    expect(result.contentHash).toBe(NEW_HASH);
    expect(await candidateEvidenceIds()).toContain(result.evidenceId);
    const correction = await readJson<Record<string, unknown>>(
      join(temp, 'corrections', 'corr_42.json'),
    );
    expect(correction.conflictAdded).toBe(true);
    expect(correction.expectedText).toContain('newer');

    const [updatedCandidate] = await readJson<Candidate[]>(
      join(temp, 'imports', 'candidates.json'),
    );
    expect(updatedCandidate.licenseUrl).toBe(OLD_URL);
    expect(updatedCandidate.expectedLicense).toBe('OFL-1.1');
    expect(updatedCandidate.status).toBe('confirmed');
    const newEvidence = await readJson<Evidence>(
      join(temp, 'evidence', `ev_${NEW_HASH.slice(0, 24)}.json`),
    );
    expect(newEvidence.sourceId).toBe('community-42');
    expect(newEvidence.sourceUrl).toBe(NEW_URL);
    expect(newEvidence.finalUrl).toBe(NEW_URL);
    expect(newEvidence.sourceRevision).toBe(COMMIT);
    expect(newEvidence.verificationStatus).toBe('community_submitted');
    expect(newEvidence.verifiedAt).toBeNull();
    expect(newEvidence.textStorage).toBe('external_only');
    expect(newEvidence.rights).toBe('third-party-original');
    expect(newEvidence.notes).toContain('issues/42');
    const oldEvidence = await readJson<Evidence>(join(temp, 'evidence', `${OLD_ID}.json`));
    expect(oldEvidence.contentHash).toBe(OLD_HASH);
    expect(oldEvidence.sourceUrl).toBe(OLD_URL);

    await normalize();
    await metrics();
    const firstFingerprint = await datasetFingerprint(temp);
    await normalize();
    await metrics();
    expect(await datasetFingerprint(temp)).toBe(firstFingerprint);
    const validation = await validate();
    expect(validation.errors).toEqual([]);
    const versionId = candidateVersionId(baseCandidate());
    const version = await readJson<Record<string, unknown>>(
      join(temp, 'versions', `${versionId}.json`),
    );
    expect(version.verificationStatus).toBe('conflicting');
    const rules = await readdir(join(temp, 'usage-rules'));
    expect(rules.length).toBe(11);
    const firstRule = await readJson<Record<string, unknown>>(
      join(temp, 'usage-rules', rules[0]),
    );
    expect(firstRule.status).toBe('conflicting');
    expect(firstRule.reviewedAt).toBeNull();
    const allRules = await Promise.all(
      rules.map((file) => readJson<Record<string, unknown>>(join(temp, 'usage-rules', file))),
    );
    expect(JSON.stringify(allRules)).not.toContain('newer');
  });

  it('preserves existing conflict metadata without new conflict fields', async () => {
    const candidate = baseCandidate({
      conflict: { type: 'license_revision', materiality: 'substantive', note: 'Existing recorded conflict.' },
    });
    await writeJson(join(temp, 'imports', 'candidates.json'), [candidate]);
    const issueFile = await writeIssue(issueBody());
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('applied');
    expect(result.conflictAdded).toBe(false);
    expect(result.conflict).toEqual(candidate.conflict);
    const [updatedCandidate] = await readJson<Candidate[]>(
      join(temp, 'imports', 'candidates.json'),
    );
    expect(updatedCandidate.conflict).toEqual(candidate.conflict);
    expect(updatedCandidate.evidenceIds).toContain(result.evidenceId);
    const correction = await readJson<Record<string, unknown>>(
      join(temp, 'corrections', 'corr_42.json'),
    );
    expect(correction.conflictAdded).toBe(false);
    expect(correction.conflict).toEqual(candidate.conflict);

    await normalize();
    await metrics();
    const validation = await validate();
    expect(validation.errors).toEqual([]);
    const versionId = candidateVersionId(baseCandidate());
    const version = await readJson<Record<string, unknown>>(
      join(temp, 'versions', `${versionId}.json`),
    );
    expect(version.verificationStatus).toBe('conflicting');
  });

  it('resolves the candidate by current evidence URL across versions', async () => {
    const otherCandidate = baseCandidate({
      id: 'cand_other',
      repositoryCommit: 'a'.repeat(40),
      licenseUrl: THIRD_URL,
      evidenceIds: [THIRD_ID],
    });
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      baseCandidate(),
      otherCandidate,
    ]);
    const otherEvidence: Evidence = {
      id: THIRD_ID,
      sourceId: 'gf-other',
      sourceType: 'license_file',
      sourceUrl: THIRD_URL,
      contentHash: THIRD_HASH,
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
      fontVersionIds: [],
      fontFileIds: [],
      licenseIds: [],
    };
    await writeJson(join(temp, 'evidence', `${THIRD_ID}.json`), otherEvidence);

    const issueFile = await writeIssue(
      issueBody({
        versionId: '',
        conflictType: 'Same license, different revision',
        conflictNote: 'Revision differs.',
      }),
    );
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('applied');
    expect(result.candidateId).toBe('cand_test');
    expect(result.evidenceId).toBe(`ev_${NEW_HASH.slice(0, 24)}`);
    const candidates = await readJson<Candidate[]>(
      join(temp, 'imports', 'candidates.json'),
    );
    expect(candidates.find((item) => item.id === 'cand_test')?.evidenceIds).toContain(
      result.evidenceId,
    );
    expect(candidates.find((item) => item.id === otherCandidate.id)?.evidenceIds).toEqual([
      THIRD_ID,
    ]);
  });

  it('treats already-linked identical content as duplicate', async () => {
    const issueFile = await writeIssue(issueBody({ source: OLD_URL }));
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('duplicate');
    await expect(readdir(join(temp, 'corrections'))).rejects.toThrow();
  });

  it('falls back to sourceId evidence when legacy candidates omit evidenceIds', async () => {
    const candidate = baseCandidate();
    delete (candidate as Partial<Candidate>).evidenceIds;
    await writeJson(join(temp, 'imports', 'candidates.json'), [candidate]);
    const issueFile = await writeIssue(issueBody({ source: OLD_URL }));
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('duplicate');
    expect(result.reason).toMatch(/already linked/);
    await expect(readdir(join(temp, 'corrections'))).rejects.toThrow();
  });

  it('rejects a declared SHA256 mismatch', async () => {
    const issueFile = await writeIssue(issueBody({ sourceSha: 'a'.repeat(64) }));
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('rejected');
    expect(result.reason).toMatch(/SHA256 mismatch/);
    expect(await candidateEvidenceIds()).toEqual([OLD_ID]);
    await expect(readdir(join(temp, 'corrections'))).rejects.toThrow();
    await expect(
      readFile(join(temp, 'evidence', `ev_${NEW_HASH.slice(0, 24)}.json`), 'utf8'),
    ).rejects.toThrow();
  });

  it('rejects non-text content types', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url === OLD_URL) {
          return new Response(OLD_TEXT, {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          });
        }
        return new Response('binary', {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        });
      }),
    );
    const issueFile = await writeIssue(issueBody());
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('rejected');
    expect(result.reason).toMatch(/text document/);
  });

  it('rejects an ambiguous family without version or evidence URL', async () => {
    const [candidate] = await readJson<Candidate[]>(join(temp, 'imports', 'candidates.json'));
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      candidate,
      baseCandidate({ id: 'cand_other', repositoryCommit: 'a'.repeat(40) }),
    ]);
    const issueFile = await writeIssue(issueBody({ versionId: '', currentEvidenceUrl: '' }));
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('rejected');
    expect(result.reason).toMatch(/multiple versions/);
  });

  it('rejects private hosts', async () => {
    const issueFile = await writeIssue(issueBody({ source: 'https://127.0.0.1/OFL.txt' }));
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('rejected');
    expect(result.reason).toMatch(/private host/);
    await expect(readdir(join(temp, 'corrections'))).rejects.toThrow();
  });

  it('rejects localhost', async () => {
    const issueFile = await writeIssue(issueBody({ source: 'https://localhost/OFL.txt' }));
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('rejected');
    expect(result.reason).toMatch(/private host/);
    await expect(readdir(join(temp, 'corrections'))).rejects.toThrow();
  });

  it('warns but does not reject when the current evidence URL is unreachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url === OLD_URL) return new Response('not found', { status: 404 });
        if (url === NEW_URL) {
          return new Response(NEW_TEXT, {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          });
        }
        return new Response('not found', { status: 404 });
      }),
    );
    const issueFile = await writeIssue(
      issueBody({
        conflictType: 'Same license, different revision',
        conflictNote: 'Copyright holder changed; OFL body unchanged.',
      }),
    );
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('applied');
    expect(result.warnings.join('\n')).toMatch(/current evidence URL is not reachable/);
    expect(await candidateEvidenceIds()).toContain(result.evidenceId);
  });

  it('warns when the current evidence content hash changed', async () => {
    const changedText = 'OFL-1.1 changed license text';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url === OLD_URL) {
          return new Response(changedText, {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          });
        }
        if (url === NEW_URL) {
          return new Response(NEW_TEXT, {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          });
        }
        return new Response('not found', { status: 404 });
      }),
    );
    const issueFile = await writeIssue(
      issueBody({
        conflictType: 'Same license, different revision',
        conflictNote: 'Copyright holder changed; OFL body unchanged.',
      }),
    );
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('applied');
    expect(result.warnings.join('\n')).toMatch(/current evidence content hash changed/);
    const oldEvidence = await readJson<Evidence>(join(temp, 'evidence', `${OLD_ID}.json`));
    expect(oldEvidence.contentHash).toBe(OLD_HASH);
    expect(await candidateEvidenceIds()).toContain(result.evidenceId);
  });

  it('resolves the candidate by version id when the family has multiple versions', async () => {
    const [candidate] = await readJson<Candidate[]>(join(temp, 'imports', 'candidates.json'));
    const other = baseCandidate({ id: 'cand_other', repositoryCommit: 'a'.repeat(40) });
    await writeJson(join(temp, 'imports', 'candidates.json'), [candidate, other]);
    const issueFile = await writeIssue(
      issueBody({
        versionId: candidateVersionId(candidate),
        conflictType: 'Same license, different revision',
        conflictNote: 'Copyright holder changed; OFL body unchanged.',
      }),
    );
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('applied');
    expect(result.candidateId).toBe(candidate.id);
    const updated = await readJson<Candidate[]>(join(temp, 'imports', 'candidates.json'));
    expect(updated.find((item) => item.id === candidate.id)?.evidenceIds).toContain(result.evidenceId);
    expect(updated.find((item) => item.id === other.id)?.evidenceIds).toEqual([OLD_ID]);
  });

  it('resolves a family and version stored in the catalog bundle', async () => {
    const candidate = baseCandidate();
    const familyId = candidateFamilyId(candidate);
    const versionId = candidateVersionId(candidate);
    await writeJson(join(temp, 'catalog', 'families.json'), [
      await readJson(join(temp, 'families', `${familyId}.json`)),
    ]);
    await writeJson(join(temp, 'catalog', 'versions.json'), [
      await readJson(join(temp, 'versions', `${versionId}.json`)),
    ]);
    await rm(join(temp, 'families', `${familyId}.json`));
    await rm(join(temp, 'versions', `${versionId}.json`));
    const issueFile = await writeIssue(
      issueBody({
        conflictType: 'Same license, different revision',
        conflictNote: 'Copyright holder changed; OFL body unchanged.',
      }),
    );
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('applied');
    expect(result.familyName).toBe(candidate.name);
    expect(result.versionId).toBe(versionId);
  });

  it('treats a re-run with the same hash as duplicate and rejects a changed hash', async () => {
    const first = await applyCorrection({
      issueFile: await writeIssue(
        issueBody({
          conflictType: 'Same license, different revision',
          conflictNote: 'Copyright holder changed; OFL body unchanged.',
        }),
      ),
    });
    expect(first.status).toBe('applied');
    const repeat = await applyCorrection({
      issueFile: await writeIssue(
        issueBody({
          conflictType: 'Same license, different revision',
          conflictNote: 'Copyright holder changed; OFL body unchanged.',
        }),
      ),
    });
    expect(repeat.status).toBe('duplicate');
    const duplicateEvents = (await listReviewEvents()).filter(
      (event) => event.summary === `Community correction #${repeat.issueNumber} closed as duplicate`,
    );
    expect(duplicateEvents).toHaveLength(1);
    expect(duplicateEvents[0]).toMatchObject({
      status: 'rejected',
      origin: 'recorded',
      source: 'community',
    });
    const edited = await applyCorrection({
      issueFile: await writeIssue(
        issueBody({
          source: THIRD_URL,
          conflictType: 'Same license, different revision',
          conflictNote: 'Copyright holder changed; OFL body unchanged.',
        }),
      ),
    });
    expect(edited.status).toBe('rejected');
    expect(edited.reason).toMatch(/different source hash/);
  });

  it('rejects a current evidence URL not linked to the candidate', async () => {
    const issueFile = await writeIssue(
      issueBody({ currentEvidenceUrl: 'https://example.com/not-linked.txt' }),
    );
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('rejected');
    expect(result.reason).toMatch(/current evidence URL/);
  });

  it('does not write files in dry-run mode', async () => {
    const issueFile = await writeIssue(
      issueBody({
        conflictType: 'Same license, different revision',
        conflictNote: 'Copyright holder changed; OFL body unchanged.',
      }),
    );
    const result = await applyCorrection({ issueFile, dryRun: true });
    expect(result.status).toBe('applied');
    expect(result.reason).toMatch(/dry-run/);
    await expect(readdir(join(temp, 'corrections'))).rejects.toThrow();
    expect(await candidateEvidenceIds()).not.toContain(result.evidenceId);
  });

  it('routes non-evidence correction types to manual review', async () => {
    const issueFile = await writeIssue(
      issueBody({ correctionType: 'Family metadata (manual review)' }),
    );
    const result = await applyCorrection({ issueFile });
    expect(result.status).toBe('manual_review');
  });
});
