import type { z } from 'zod';
import type {
  CandidateRecord,
  ConflictMeta,
  CorrectionRecord,
  EvidenceRecord,
  FontFamilyRecord,
  FontFileRecord,
  FontVersionRecord,
  LicenseRecord,
  ManifestRecord,
  ReviewEventRecord,
  SourceRecord,
  UsageRuleRecord,
} from './schema.js';

export type Source = z.infer<typeof SourceRecord>;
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
