import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { metrics, normalize, validate } from './commands.js';
import { normalizeLicenseText } from './license-diff-core.js';
import {
  LICENSE_SNAPSHOT_CLAUSE_MAX_CHARS,
  LICENSE_SNAPSHOT_MAX_CLAUSES,
  LicenseSnapshotIndexSchema,
  LicenseSnapshotSchema,
} from './license-snapshot-schema.js';
import {
  LicenseSnapshotError,
  buildLicenseSnapshot,
  captureEvidenceSnapshots,
  captureSnapshotForEvidence,
  licenseSnapshotCommand,
  loadLicenseSnapshots,
  snapshotIndexPath,
  validateLicenseSnapshot,
} from './license-snapshots.js';
import { getDataDir, readJson, setDataDir, sha256, stableStringify, writeJson } from './util.js';

const SAMPLE_TEXT = `Copyright 2024 Example Foundry

This Font Software is licensed under the SIL Open Font License, Version 1.1.

1) Neither the Font Software nor any of its individual components may be sold by itself.

2) The Font Software may not be embedded in mobile applications without prior written permission.

3) Redistribution of the Font Software must include the copyright notice and this license.

4) The Font Software, modified or unmodified, in part or in whole, must be distributed entirely under this license.

5) This license becomes null and void if any of the above conditions are not met.

6) THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.

7) The Reserved Font Name "Example" must not be used for modified versions.

8) For purposes of this license, "Font Software" means the set of files released by the Copyright Holder.
`;
const SAMPLE_HASH = sha256(SAMPLE_TEXT);
const SAMPLE_URL = 'https://raw.githubusercontent.com/google/fonts/abc/ofl/example/OFL.txt';

describe('license snapshot index (EXT-08)', () => {
  it('builds a deterministic excerpt snapshot with hashes, anchors and facts', () => {
    const snapshot = buildLicenseSnapshot(SAMPLE_TEXT, {
      source: 'evidence',
      evidenceId: 'ev_sample',
      sourceUrl: SAMPLE_URL,
      retrievedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(LicenseSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(snapshot.id).toMatch(/^lsnap_[a-f0-9]{16}$/);
    expect(snapshot.contentHash).toBe(SAMPLE_HASH);
    expect(snapshot.normalizedHash).toBe(sha256(normalizeLicenseText(SAMPLE_TEXT)));
    expect(snapshot.byteLength).toBe(Buffer.byteLength(SAMPLE_TEXT, 'utf8'));
    expect(snapshot.textStorage).toBe('excerpt_only');
    expect(snapshot.wordingGate).toEqual({
      status: 'pending_legal_review',
      externalExplanatoryCopy: null,
      mode: 'text_change_and_dimensions_only',
    });
    expect(snapshot.clauses.length).toBeGreaterThanOrEqual(4);
    expect(snapshot.clauses.length).toBeLessThanOrEqual(LICENSE_SNAPSHOT_MAX_CLAUSES);
    for (const clause of snapshot.clauses) {
      expect(clause.anchor).toBe(`p-${String(clause.paragraphIndex + 1).padStart(2, '0')}`);
      expect(clause.text.length).toBeLessThanOrEqual(LICENSE_SNAPSHOT_CLAUSE_MAX_CHARS);
      expect(clause.textHash).toBe(sha256(clause.text));
      expect(clause.paragraphHash).toMatch(/^[a-f0-9]{64}$/);
      expect(clause.changeTypes.length).toBeGreaterThan(0);
    }
    const restricted = snapshot.clauses.find(
      (clause) => clause.facts.restrictionCount > 0 && clause.affectedDimensions.length > 0,
    );
    expect(restricted).toBeTruthy();
    expect(snapshot.clauses.some((clause) => clause.paragraphIndex === 0)).toBe(true);
    const rfn = snapshot.clauses.find((clause) => clause.text.includes('Reserved Font Name'));
    expect(rfn?.facts.reservedFontName).toBe(true);
    expect(rfn?.affectedDimensions).toContain('modification');
    expect(validateLicenseSnapshot(snapshot)).toEqual([]);
    expect(JSON.stringify(buildLicenseSnapshot(SAMPLE_TEXT, {
      source: 'evidence',
      evidenceId: 'ev_sample',
      sourceUrl: SAMPLE_URL,
      retrievedAt: '2026-12-01T00:00:00.000Z',
    }))).toBe(JSON.stringify(snapshot));
  });

  it('truncates long clauses while keeping the excerpt hash verifiable', () => {
    const long = `Copyright 2024 Example Foundry\n\n${'You may not sell the Font Software by itself. '.repeat(20)}`;
    const snapshot = buildLicenseSnapshot(long, { source: 'url', sourceUrl: SAMPLE_URL });
    for (const clause of snapshot.clauses) {
      expect(clause.text.length).toBeLessThanOrEqual(LICENSE_SNAPSHOT_CLAUSE_MAX_CHARS);
      expect(clause.textHash).toBe(sha256(clause.text));
      if (clause.text.endsWith('…')) expect(clause.truncated).toBe(true);
    }
  });

  it('flags tampered excerpt hashes, facts, ids, unsafe URLs and unknown evidence', () => {
    const snapshot = buildLicenseSnapshot(SAMPLE_TEXT, {
      source: 'evidence',
      evidenceId: 'ev_sample',
      sourceUrl: SAMPLE_URL,
      retrievedAt: '2026-12-01T00:00:00.000Z',
    });
    const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
    const badHash = clone(snapshot);
    badHash.clauses[0].text = `${badHash.clauses[0].text} altered`;
    expect(validateLicenseSnapshot(badHash).some((issue) => issue.includes('textHash'))).toBe(true);

    const badFacts = clone(snapshot);
    badFacts.clauses[0].truncated = false;
    badFacts.clauses[0].facts.copyright = !badFacts.clauses[0].facts.copyright;
    expect(validateLicenseSnapshot(badFacts).some((issue) => issue.includes('facts'))).toBe(true);

    const badId = clone(snapshot);
    badId.id = 'lsnap_0000000000000000';
    expect(validateLicenseSnapshot(badId).some((issue) => issue.includes('id '))).toBe(true);

    const badUrl = clone(snapshot);
    badUrl.sourceUrl = 'http://localhost/OFL.txt';
    expect(validateLicenseSnapshot(badUrl).some((issue) => issue.includes('public https'))).toBe(true);

    const badEvidence = clone(snapshot);
    badEvidence.evidenceId = 'ev_missing';
    const issues = validateLicenseSnapshot(badEvidence, {
      evidenceIds: new Set(['ev_other']),
      evidenceHashes: new Set([sha256('other')]),
    });
    expect(issues.some((issue) => issue.includes('unknown evidenceId'))).toBe(true);
    expect(issues.some((issue) => issue.includes('no matching evidence'))).toBe(true);

    const mismatchedEvidence = validateLicenseSnapshot(snapshot, {
      evidenceById: new Map([['ev_sample', { contentHash: sha256('different'), sourceUrl: SAMPLE_URL }]]),
    });
    expect(mismatchedEvidence.some((issue) => issue.includes('contentHash does not match'))).toBe(true);
  });

  it('captures evidence snapshots only when the fetched hash matches evidence', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'fontledger-snap-'));
    const original = getDataDir();
    setDataDir(temp);
    try {
      await writeJson(join(temp, 'evidence', 'ev_sample.json'), {
        id: 'ev_sample',
        sourceId: 'src_test',
        sourceType: 'license_file',
        sourceUrl: SAMPLE_URL,
        contentHash: SAMPLE_HASH,
        retrievedAt: '2026-12-01T00:00:00.000Z',
        verifiedAt: null,
        verificationStatus: 'community_submitted',
        textStorage: 'external_only',
        rights: 'third-party-original',
      });
      const fetchText = async () => ({
        text: SAMPLE_TEXT,
        finalUrl: SAMPLE_URL,
        sha256: SAMPLE_HASH,
        fetchedAt: '2026-12-11T00:00:00.000Z',
      });
      const first = await captureSnapshotForEvidence('ev_sample', { dataDir: temp, fetchText });
      expect(first.added).toBe(true);
      const stored = await loadLicenseSnapshots(temp);
      expect(stored).toHaveLength(1);
      expect(stored[0].id).toBe(first.snapshot.id);
      const raw = await readFile(snapshotIndexPath(temp), 'utf8');
      expect(raw).toBe(stableStringify(stored));
      expect(LicenseSnapshotIndexSchema.safeParse(JSON.parse(raw)).success).toBe(true);

      const second = await captureSnapshotForEvidence('ev_sample', { dataDir: temp, fetchText });
      expect(second.added).toBe(false);
      expect(await loadLicenseSnapshots(temp)).toHaveLength(1);

      const bulk = await captureEvidenceSnapshots({
        evidenceIds: ['ev_sample'],
        dataDir: temp,
        fetchText,
      });
      expect(bulk.captured).toBe(0);
      expect(bulk.skipped).toBe(1);

      await expect(
        captureSnapshotForEvidence('ev_sample', {
          dataDir: temp,
          fetchText: async () => ({
            text: `${SAMPLE_TEXT}tampered`,
            finalUrl: SAMPLE_URL,
            sha256: sha256(`${SAMPLE_TEXT}tampered`),
            fetchedAt: '2026-12-11T00:00:00.000Z',
          }),
        }),
      ).rejects.toBeInstanceOf(LicenseSnapshotError);
    } finally {
      setDataDir(original);
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('validates the snapshot index through the dataset validate command', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'fontledger-snap-validate-'));
    const original = getDataDir();
    setDataDir(temp);
    try {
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
          licenseUrl: SAMPLE_URL,
          tags: [],
        },
      ]);
      await writeJson(join(temp, 'imports', 'candidates.json'), [
        {
          id: 'cand_test',
          sourceId: 'src_test',
          name: 'Test Sans',
          licenseUrl: SAMPLE_URL,
          repositoryCommit: '9710da1eacb3be272583c3224dcb70f9da6eadbb',
          expectedLicense: 'OFL-1.1',
          evidenceIds: ['ev_sample'],
          discoveredAt: '2026-12-03T00:00:00.000Z',
        },
      ]);
      await writeJson(join(temp, 'evidence', 'ev_sample.json'), {
        id: 'ev_sample',
        sourceId: 'src_test',
        sourceType: 'license_file',
        sourceUrl: SAMPLE_URL,
        contentHash: SAMPLE_HASH,
        retrievedAt: '2026-12-01T00:00:00.000Z',
        verifiedAt: null,
        verificationStatus: 'community_submitted',
        textStorage: 'external_only',
        rights: 'third-party-original',
      });
      await normalize();
      await captureSnapshotForEvidence('ev_sample', {
        dataDir: temp,
        fetchText: async () => ({
          text: SAMPLE_TEXT,
          finalUrl: SAMPLE_URL,
          sha256: SAMPLE_HASH,
          fetchedAt: '2026-12-11T00:00:00.000Z',
        }),
      });
      await metrics();
      expect((await validate()).errors).toEqual([]);

      const stored = await loadLicenseSnapshots(temp);
      stored[0].clauses[0].text = `${stored[0].clauses[0].text}!`;
      await writeJson(snapshotIndexPath(temp), stored);
      const invalid = await validate();
      expect(invalid.errors.some((error) => error.includes('textHash does not match'))).toBe(true);
    } finally {
      setDataDir(original);
      await rm(temp, { recursive: true, force: true });
    }
  });

  it('supports CLI verify and capture usage errors', async () => {
    const code = await licenseSnapshotCommand(['capture']);
    expect(code).toBe(2);
    const verifyCode = await licenseSnapshotCommand(['verify']);
    expect(verifyCode).toBe(0);
  });
});
