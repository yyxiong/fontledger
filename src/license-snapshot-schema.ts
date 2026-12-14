import { z } from 'zod';
import { UsageDimension } from './schema.js';
import { LicenseChangeType, LicenseDiffWordingGateSchema } from './license-diff-schema.js';

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const NonNegativeInt = z.number().int().nonnegative();

export const LICENSE_SNAPSHOTS_DIR = 'license-snapshots';
export const LICENSE_SNAPSHOT_INDEX_FILE = 'index.json';
export const LICENSE_SNAPSHOT_PARAGRAPHS_FILE = 'paragraphs.json';
export const LICENSE_SNAPSHOT_MAX_CLAUSES = 5;
export const LICENSE_SNAPSHOT_CLAUSE_MAX_CHARS = 300;

export const LicenseSnapshotClauseFactsSchema = z.object({
  restrictionCount: NonNegativeInt,
  obligationCount: NonNegativeInt,
  permissionCount: NonNegativeInt,
  copyright: z.boolean(),
  attribution: z.boolean(),
  reservedFontName: z.boolean(),
  redistribution: z.boolean(),
  modification: z.boolean(),
  commercialUse: z.boolean(),
  embedding: z.boolean(),
  termination: z.boolean(),
  warrantyLiability: z.boolean(),
  patentTrademark: z.boolean(),
  definitions: z.boolean(),
});

export const LicenseSnapshotClauseSchema = z.object({
  anchor: z.string().regex(/^p-\d{2,3}$/),
  paragraphIndex: NonNegativeInt,
  text: z.string().min(1).max(LICENSE_SNAPSHOT_CLAUSE_MAX_CHARS),
  textHash: Sha256,
  paragraphHash: Sha256,
  truncated: z.boolean(),
  facts: LicenseSnapshotClauseFactsSchema,
  changeTypes: z.array(LicenseChangeType).min(1),
  affectedDimensions: z.array(UsageDimension),
});

export const LicenseSnapshotSchema = z.object({
  schemaVersion: z.literal('1.0'),
  tool: z.literal('fontledger-license-snapshots'),
  id: z.string().regex(/^lsnap_[a-f0-9]{16}$/),
  source: z.enum(['evidence', 'url', 'file']),
  evidenceId: z.string().min(1).nullable(),
  sourceUrl: z.string().min(1).nullable(),
  retrievedAt: z.string().min(1).nullable(),
  contentHash: Sha256,
  normalizedHash: Sha256,
  byteLength: NonNegativeInt,
  textStorage: z.literal('excerpt_only'),
  clauses: z.array(LicenseSnapshotClauseSchema).min(1).max(LICENSE_SNAPSHOT_MAX_CLAUSES),
  wordingGate: LicenseDiffWordingGateSchema,
});

export const LicenseSnapshotIndexSchema = z.array(LicenseSnapshotSchema);

export const LicenseSnapshotParagraphsSchema = z.object({
  schemaVersion: z.literal('1.0'),
  tool: z.literal('fontledger-license-snapshot-paragraphs'),
  paragraphs: z.record(z.string().regex(/^[a-f0-9]{64}:p-\d{2,3}$/), z.string().min(1)),
});

export type LicenseSnapshotParagraphMap = z.infer<typeof LicenseSnapshotParagraphsSchema>['paragraphs'];

export type LicenseSnapshotClauseFacts = z.infer<typeof LicenseSnapshotClauseFactsSchema>;
export type LicenseSnapshotClause = z.infer<typeof LicenseSnapshotClauseSchema>;
export type LicenseSnapshotRecord = z.infer<typeof LicenseSnapshotSchema>;
export type LicenseSnapshotIndex = z.infer<typeof LicenseSnapshotIndexSchema>;
