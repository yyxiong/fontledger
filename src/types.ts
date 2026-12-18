import type { z } from 'zod';
import type {
  AliasRecord,
  CandidateRecord,
  ConflictMeta,
  CorrectionRecord,
  CoverageReportRecord,
  CoverageRequestEntryRecord,
  CoverageRequestsRecord,
  DiscoveryRecord,
  DiscoveryRecipeRecord,
  AdmissionsInputRecord,
  AdmissionReportRecord,
  EvidenceRecord,
  FontFamilyRecord,
  FontFileRecord,
  FontVersionRecord,
  HistoryArtifactRecord,
  HistoryFamilySnapshotRecord,
  HistoryReleaseSnapshotRecord,
  HistoryRuleStatusCountsRecord,
  RenderSnapshotHistoryRecord,
  RenderSnapshotHistoryScriptRecord,
  RenderSnapshotStatusCountsRecord,
  LicenseRecord,
  ManifestRecord,
  ReviewEventRecord,
  SourceRecord,
  TriageDecisionsRecord,
  TriageReportRecord,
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
export type RenderSnapshotHistory = z.infer<typeof RenderSnapshotHistoryRecord>;
export type RenderSnapshotHistoryScript = z.infer<typeof RenderSnapshotHistoryScriptRecord>;
export type RenderSnapshotStatusCounts = z.infer<typeof RenderSnapshotStatusCountsRecord>;
export type TriageReport = z.infer<typeof TriageReportRecord>;
export type TriageDecisions = z.infer<typeof TriageDecisionsRecord>;
export type CoverageReport = z.infer<typeof CoverageReportRecord>;
export type CoverageRequestEntry = z.infer<typeof CoverageRequestEntryRecord>;
export type CoverageRequests = z.infer<typeof CoverageRequestsRecord>;
export type DiscoveryConfig = z.infer<typeof DiscoveryRecord>;
export type DiscoveryRecipe = z.infer<typeof DiscoveryRecipeRecord>;
export type AdmissionsInput = z.infer<typeof AdmissionsInputRecord>;
export type Admission = AdmissionsInput['admissions'][number];
export type AdmissionReport = z.infer<typeof AdmissionReportRecord>;
