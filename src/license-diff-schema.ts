import { z } from 'zod';
import { ConflictType, UsageDimension } from './schema.js';

export const LicenseChangeType = z.enum([
  'license_replaced',
  'restriction_added',
  'restriction_removed',
  'obligation_added',
  'obligation_removed',
  'scope_expanded',
  'scope_reduced',
  'copyright_notice_changed',
  'attribution_changed',
  'redistribution_changed',
  'modification_changed',
  'commercial_use_changed',
  'embedding_changed',
  'termination_changed',
  'warranty_liability_changed',
  'patent_trademark_changed',
  'definitions_changed',
  'other_text_change',
]);

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const NonNegativeInt = z.number().int().nonnegative();
const Unit = z.number().min(0).max(1);

export const LicenseDiffInputSchema = z.object({
  source: z.enum(['file', 'url', 'evidence', 'source']),
  label: z.string().min(1),
  url: z.string().regex(/^https:\/\/[^\s]+$/).nullable(),
  evidenceId: z.string().min(1).nullable(),
  version: z.string().min(1).nullable(),
  retrievedAt: z.string().min(1).nullable(),
  contentHash: Sha256,
  normalizedHash: Sha256,
  byteLength: NonNegativeInt,
});

export const LicenseDiffSentenceSchema = z.object({
  kind: z.enum(['unchanged', 'added', 'removed', 'modified']),
  beforeIndex: NonNegativeInt.nullable(),
  afterIndex: NonNegativeInt.nullable(),
  beforeText: z.string().nullable(),
  afterText: z.string().nullable(),
  similarity: Unit,
});

export const LicenseDiffParagraphSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['unchanged', 'added', 'removed', 'modified']),
  beforeIndex: NonNegativeInt.nullable(),
  afterIndex: NonNegativeInt.nullable(),
  similarity: Unit,
  beforeText: z.string().nullable(),
  afterText: z.string().nullable(),
  sentenceCountBefore: NonNegativeInt,
  sentenceCountAfter: NonNegativeInt,
  sentences: z.array(LicenseDiffSentenceSchema),
});

export const LicenseDiffChangeSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['added', 'removed', 'modified']),
  paragraphId: z.string().min(1),
  beforeParagraphIndex: NonNegativeInt.nullable(),
  afterParagraphIndex: NonNegativeInt.nullable(),
  beforeSentenceIndex: NonNegativeInt.nullable(),
  afterSentenceIndex: NonNegativeInt.nullable(),
  beforeText: z.string().nullable(),
  afterText: z.string().nullable(),
  similarity: Unit,
  changeTypes: z.array(LicenseChangeType).min(1),
  affectedDimensions: z.array(UsageDimension),
  signals: z.array(z.string()),
});

export const LicenseDiffConflictRefSchema = z.object({
  sourceId: z.string().min(1),
  versionId: z.string().min(1),
  familyId: z.string().min(1),
  familyName: z.string().min(1),
  type: ConflictType,
  note: z.string().min(1),
});

export const LicenseDiffSummarySchema = z.object({
  paragraphsBefore: NonNegativeInt,
  paragraphsAfter: NonNegativeInt,
  paragraphsAdded: NonNegativeInt,
  paragraphsRemoved: NonNegativeInt,
  paragraphsModified: NonNegativeInt,
  paragraphsUnchanged: NonNegativeInt,
  sentencesBefore: NonNegativeInt,
  sentencesAfter: NonNegativeInt,
  sentencesAdded: NonNegativeInt,
  sentencesRemoved: NonNegativeInt,
  sentencesModified: NonNegativeInt,
  sentencesUnchanged: NonNegativeInt,
  changedClauses: NonNegativeInt,
  textSimilarity: Unit,
  unchangedRatio: Unit,
  substantiveChanges: z.boolean(),
});

export const LicenseDiffWordingGateSchema = z.object({
  status: z.literal('pending_legal_review'),
  externalExplanatoryCopy: z.null(),
  mode: z.literal('text_change_and_dimensions_only'),
});

export const LicenseDiffDisplaySchema = z.object({
  mode: z.literal('text_change_and_dimensions_only'),
  clauseCount: NonNegativeInt,
  changeTypes: z.array(LicenseChangeType),
  affectedDimensions: z.array(UsageDimension),
  clauses: z.array(
    z.object({
      id: z.string().min(1),
      kind: z.enum(['added', 'removed', 'modified']),
      changeTypes: z.array(LicenseChangeType).min(1),
      affectedDimensions: z.array(UsageDimension),
      beforeText: z.string().nullable(),
      afterText: z.string().nullable(),
    }),
  ),
});

export const LicenseDiffSourceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  familyId: z.string().min(1).nullable(),
  familyName: z.string().min(1).nullable(),
  versionId: z.string().min(1).nullable(),
});

export const LicenseDiffReportSchema = z.object({
  schemaVersion: z.literal('1.0'),
  tool: z.literal('fontledger-license-diff'),
  id: z.string().regex(/^diff_[a-f0-9]{16}$/),
  source: LicenseDiffSourceSchema.nullable(),
  before: LicenseDiffInputSchema,
  after: LicenseDiffInputSchema,
  identical: z.boolean(),
  formattingOnly: z.boolean(),
  changeTypes: z.array(LicenseChangeType),
  affectedDimensions: z.array(UsageDimension),
  summary: LicenseDiffSummarySchema,
  paragraphs: z.array(LicenseDiffParagraphSchema),
  changes: z.array(LicenseDiffChangeSchema),
  conflictRefs: z.array(LicenseDiffConflictRefSchema),
  review: z.object({
    required: z.boolean(),
    reasons: z.array(z.string().min(1)),
    queueItemId: z.string().regex(/^ldq_[a-f0-9]{16}$/),
  }),
  display: LicenseDiffDisplaySchema,
  wordingGate: LicenseDiffWordingGateSchema,
});

export const LicenseDiffCorrectionDraftSchema = z.object({
  correctionType: z.enum(['evidence_link', 'license_text']),
  familyId: z.string().min(1),
  versionId: z.string().min(1).nullable(),
  currentEvidenceUrl: z.string().regex(/^https:\/\/[^\s]+$/).nullable(),
  sourceUrl: z.string().regex(/^https:\/\/[^\s]+$/),
  expectedSha256: Sha256,
  expectedText: z.string().min(1).max(4000),
  conflictType: ConflictType.nullable(),
  conflictNote: z.string().min(1).max(500).nullable(),
});

export const LicenseDiffReviewQueueItemSchema = z.object({
  id: z.string().regex(/^ldq_[a-f0-9]{16}$/),
  diffId: z.string().regex(/^diff_[a-f0-9]{16}$/),
  status: z.enum(['pending', 'in_review', 'resolved', 'dismissed']),
  sourceId: z.string().min(1).nullable(),
  familyId: z.string().min(1).nullable(),
  familyName: z.string().min(1).nullable(),
  versionId: z.string().min(1).nullable(),
  beforeHash: Sha256,
  afterHash: Sha256,
  changeTypes: z.array(LicenseChangeType).min(1),
  affectedDimensions: z.array(UsageDimension),
  changedClauses: NonNegativeInt,
  textSimilarity: Unit,
  formattingOnly: z.boolean(),
  reviewReasons: z.array(z.string().min(1)),
  conflictRef: LicenseDiffConflictRefSchema.nullable(),
  correctionDraft: LicenseDiffCorrectionDraftSchema.nullable(),
  detectedAt: z.string().min(1).nullable(),
  wordingGate: LicenseDiffWordingGateSchema,
});

export const LicenseDiffReviewQueueSchema = z.array(LicenseDiffReviewQueueItemSchema);

export const LICENSE_DIFFS_DIR = 'license-diffs';
export const LICENSE_DIFF_QUEUE_FILE = 'review-queue.json';
export const LICENSE_DIFF_RECORDS_DIR = 'records';

export type LicenseChangeTypeValue = z.infer<typeof LicenseChangeType>;
export type LicenseDiffReport = z.infer<typeof LicenseDiffReportSchema>;
export type LicenseDiffReviewQueueItem = z.infer<typeof LicenseDiffReviewQueueItemSchema>;
