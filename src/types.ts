import type { z } from 'zod';
import type {
  AliasRecord,
  CandidateRecord,
  ConflictMeta,
  CorrectionRecord,
  EvidenceRecord,
  FontFamilyRecord,
  FontFileRecord,
  FontVersionRecord,
  HistoryArtifactRecord,
  HistoryFamilySnapshotRecord,
  HistoryReleaseSnapshotRecord,
  HistoryRuleStatusCountsRecord,
  LicenseRecord,
  ManifestRecord,
  ReviewEventRecord,
  SourceRecord,
  UsageRuleRecord,
} from './schema.js';

export type Source = z.infer<typeof SourceRecord>;
export type Alias = z.infer<typeof AliasRecord>;
export type Candidate = z.infer<typeof CandidateRecord>;
export type Conflict = z.infer<typeof ConflictMeta>;
export type Correction = z.infer<typeof CorrectionRecord>;
export type Evidence = z.infer<typeof EvidenceRecord>;
export type Family = z.infer<typeof FontFamilyRecord>;
export type Version = z.infer<typeof FontVersionRecord>;
export type FontFile = z.infer<typeof FontFileRecord>;
export type License = z.infer<typeof LicenseRecord>;
export type UsageRule = z.infer<typeof UsageRuleRecord>;
export type Manifest = z.infer<typeof ManifestRecord>;
export type ReviewEvent = z.infer<typeof ReviewEventRecord>;
export type HistoryFamilySnapshot = z.infer<typeof HistoryFamilySnapshotRecord>;
export type HistoryRuleStatusCounts = z.infer<typeof HistoryRuleStatusCountsRecord>;
export type HistoryReleaseSnapshot = z.infer<typeof HistoryReleaseSnapshotRecord>;
export type HistoryArtifact = z.infer<typeof HistoryArtifactRecord>;
