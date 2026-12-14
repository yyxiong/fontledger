import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { runLicenseDiffBacktest } from './license-diff.js';
import {
  LicenseSnapshotIndexSchema,
  LicenseSnapshotParagraphsSchema,
} from './license-snapshot-schema.js';
import { sha256 } from './util.js';
import { isPublicReviewUrl } from './review-history.js';
import { validateLicenseSnapshot } from './license-snapshots.js';

const REAL_CASES_URL = new URL('../evaluation/license-diff/real-history-cases.json', import.meta.url);
const SNAPSHOT_INDEX_URL = new URL('../datasets/license-snapshots/index.json', import.meta.url);
const SNAPSHOT_PARAGRAPHS_URL = new URL('../datasets/license-snapshots/paragraphs.json', import.meta.url);
const EVIDENCE_DIR_URL = new URL('../datasets/evidence/', import.meta.url);

interface RealCase {
  id: string;
  kind: string;
  source: {
    versionId: string;
    beforeEvidenceId: string;
    afterEvidenceId: string;
    beforeUrl: string;
    afterUrl: string;
    beforeContentHash: string;
    afterContentHash: string;
  };
  before: { text: string; excerptHash: string };
  after: { text: string; excerptHash: string };
  expected: { affectedDimensions?: string[] };
}

describe('EXT-08 real history backtest and excerpt hash verification', () => {
  it('has 20 source-linked real license revision changes', () => {
    const cases = JSON.parse(readFileSync(REAL_CASES_URL, 'utf8')) as RealCase[];
    expect(cases).toHaveLength(20);
    expect(new Set(cases.map((item) => item.id)).size).toBe(20);
    expect(new Set(cases.map((item) => item.source.versionId)).size).toBeGreaterThanOrEqual(10);

    for (const testCase of cases) {
      expect(testCase.kind, testCase.id).toBe('real_history');
      expect(testCase.source.versionId, testCase.id).toMatch(/^ver_[a-f0-9]+$/);
      expect(isPublicReviewUrl(testCase.source.beforeUrl), testCase.id).toBe(true);
      expect(isPublicReviewUrl(testCase.source.afterUrl), testCase.id).toBe(true);
      expect(testCase.source.beforeContentHash, testCase.id).toMatch(/^[a-f0-9]{64}$/);
      expect(testCase.source.afterContentHash, testCase.id).toMatch(/^[a-f0-9]{64}$/);
      expect(testCase.before.excerptHash, testCase.id).toBe(sha256(testCase.before.text));
      expect(testCase.after.excerptHash, testCase.id).toBe(sha256(testCase.after.text));
      expect(testCase.expected.affectedDimensions?.length, testCase.id).toBeGreaterThan(0);

      for (const [evidenceId, sourceUrl, contentHash] of [
        [testCase.source.beforeEvidenceId, testCase.source.beforeUrl, testCase.source.beforeContentHash],
        [testCase.source.afterEvidenceId, testCase.source.afterUrl, testCase.source.afterContentHash],
      ] as const) {
        const evidencePath = new URL(`${evidenceId}.json`, EVIDENCE_DIR_URL);
        expect(existsSync(evidencePath), `${testCase.id}: ${evidenceId}`).toBe(true);
        const evidence = JSON.parse(readFileSync(evidencePath, 'utf8')) as {
          sourceUrl?: string;
          contentHash?: string;
        };
        expect(evidence.sourceUrl, `${testCase.id}: ${evidenceId}`).toBe(sourceUrl);
        expect(evidence.contentHash, `${testCase.id}: ${evidenceId}`).toBe(contentHash);
      }
    }
  });

  it('maps at least 18 of 20 real changes to the expected affected dimensions without legal conclusions', async () => {
    const result = await runLicenseDiffBacktest({ casesPath: REAL_CASES_URL.pathname });
    expect(result.total).toBe(20);
    expect(result.dimensionCases).toBe(20);
    expect(result.dimensionPassed).toBeGreaterThanOrEqual(18);
    expect(result.dimensionPassRate).toBeGreaterThanOrEqual(0.9);
    expect(result.falsePositiveCases).toBe(0);
    expect(result.legalConclusionViolations).toBe(0);
    expect(result.failed).toBe(0);
  });

  it('verifies every published snapshot excerpt hash against its text', () => {
    const parsed = LicenseSnapshotIndexSchema.parse(
      JSON.parse(readFileSync(SNAPSHOT_INDEX_URL, 'utf8')),
    );
    const sidecar = LicenseSnapshotParagraphsSchema.parse(
      JSON.parse(readFileSync(SNAPSHOT_PARAGRAPHS_URL, 'utf8')),
    );
    expect(parsed.length).toBeGreaterThanOrEqual(1400);
    expect(Object.keys(sidecar.paragraphs).length).toBeGreaterThanOrEqual(2900);
    const evidenceIds = new Set<string>();
    const evidenceHashes = new Set<string>();
    const evidenceById = new Map<string, { contentHash?: string | null; sourceUrl?: string | null }>();
    for (const entry of readdirEvidence()) {
      const evidence = JSON.parse(readFileSync(new URL(entry, EVIDENCE_DIR_URL), 'utf8')) as {
        id: string;
        contentHash: string;
        sourceUrl: string;
      };
      evidenceIds.add(evidence.id);
      evidenceHashes.add(evidence.contentHash);
      evidenceById.set(evidence.id, {
        contentHash: evidence.contentHash,
        sourceUrl: evidence.sourceUrl,
      });
    }
    for (const snapshot of parsed) {
      for (const clause of snapshot.clauses) {
        expect(clause.textHash, `${snapshot.id}:${clause.anchor}`).toBe(sha256(clause.text));
        expect(clause.paragraphHash, `${snapshot.id}:${clause.anchor}`).toMatch(/^[a-f0-9]{64}$/);
      }
      expect(
        validateLicenseSnapshot(snapshot, {
          evidenceIds,
          evidenceHashes,
          evidenceById,
          paragraphs: sidecar.paragraphs,
        }),
        snapshot.id,
      ).toEqual([]);
    }
  });
});

function readdirEvidence(): string[] {
  return readdirSync(EVIDENCE_DIR_URL).filter((name) => name.endsWith('.json'));
}
