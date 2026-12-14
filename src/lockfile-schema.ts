import { z } from 'zod';
import { RuleStatus, UsageDimension } from './schema.js';

const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
const DataReleaseTag = z.string().regex(/^data-v\d+\.\d+\.\d+$/);

export const LockfileEvidenceSchema = z.object({
  id: z.string().min(1),
  sourceId: z.string().min(1),
  sourceType: z.string().min(1),
  sourceUrl: z.string().min(1),
  finalUrl: z.string().min(1).optional(),
  sourceRevision: z.string().min(1).optional(),
  contentHash: Sha256Hex,
  retrievedAt: z.string().min(1),
  verifiedAt: z.string().nullable(),
  verificationStatus: z.string().min(1),
});

export const LockfileLicenseSchema = z.object({
  id: z.string().min(1),
  canonicalName: z.string().min(1),
  spdxId: z.string().nullable(),
  licenseRef: z.string().min(1).optional(),
  category: z.string().min(1),
  redistributionPolicy: z.string().min(1),
});

export const LockfileDimensionSchema = z.object({
  dimension: UsageDimension,
  status: RuleStatus,
  ruleId: z.string().min(1).nullable(),
  ruleVersion: z.string().min(1).nullable(),
  reviewedAt: z.string().nullable(),
  reason: z.string().min(1).optional(),
  conditions: z.array(z.string()),
  evidenceIds: z.array(z.string().min(1)),
  evidence: z.array(LockfileEvidenceSchema),
  license: LockfileLicenseSchema.nullable(),
});

export const LockfileFileSchema = z.object({
  sha256: Sha256Hex,
  origin: z.enum(['dataset', 'project']),
  filename: z.string().min(1),
  format: z.enum(['ttf', 'otf', 'woff', 'woff2', 'other']),
  size: z.number().int().nonnegative().nullable().optional(),
  path: z.string().min(1).optional(),
  sourceUrl: z.string().min(1).optional(),
  fileId: z.string().min(1).optional(),
  matchedDatasetFileId: z.string().min(1).optional(),
});

export const LockfileSourceSchema = z.object({
  kind: z.enum(['package.json', 'css-font-face', 'local-file']),
  path: z.string().min(1),
  locator: z.string().min(1),
  packageName: z.string().min(1).optional(),
  packageVersion: z.string().min(1).optional(),
  weight: z.string().min(1).optional(),
  style: z.string().min(1).optional(),
  urls: z.array(z.string()).optional(),
  sha256: Sha256Hex.optional(),
});

export const LockfileUseSchema = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  inputNames: z.array(z.string().min(1)),
  resolution: z.enum(['file_sha256', 'family_name', 'unmatched', 'ambiguous_version']),
  status: RuleStatus,
  blocking: z.boolean(),
  blockingReasons: z.array(z.string().min(1)),
  family: z
    .object({
      id: z.string().min(1),
      name: z.string().min(1),
      normalizedName: z.string().min(1),
      tier: z.string().min(1).optional(),
    })
    .nullable(),
  version: z
    .object({
      id: z.string().min(1),
      version: z.string().nullable(),
      repositoryCommit: z.string().nullable().optional(),
      verificationStatus: z.string().min(1),
      releasedAt: z.string().min(1).optional(),
      commitDate: z.string().min(1).optional(),
    })
    .nullable(),
  sources: z.array(LockfileSourceSchema).min(1),
  files: z.array(LockfileFileSchema),
  dimensions: z.array(LockfileDimensionSchema).min(1),
});

export const LockfileSchema = z.object({
  schemaVersion: z.literal('1.0'),
  dataset: z.object({
    release: DataReleaseTag,
    sha256: Sha256Hex,
    schemaVersion: z.string().min(1),
    pipelineVersion: z.string().min(1),
    generatedAt: z.string().min(1),
  }),
  policy: z.object({
    dimensions: z.array(UsageDimension).min(1),
    blockingStatuses: z.array(RuleStatus).min(1),
  }),
  uses: z.array(LockfileUseSchema),
  summary: z.object({
    uses: z.number().int().nonnegative(),
    resolved: z.number().int().nonnegative(),
    unresolved: z.number().int().nonnegative(),
    blocking: z.number().int().nonnegative(),
    statuses: z.object({
      allowed: z.number().int().nonnegative(),
      conditional: z.number().int().nonnegative(),
      restricted: z.number().int().nonnegative(),
      unknown: z.number().int().nonnegative(),
      conflicting: z.number().int().nonnegative(),
    }),
  }),
});

export type Lockfile = z.infer<typeof LockfileSchema>;
export type LockfileUse = z.infer<typeof LockfileUseSchema>;
export type LockfileDimension = z.infer<typeof LockfileDimensionSchema>;
export type LockfileFile = z.infer<typeof LockfileFileSchema>;
export type LockfileSource = z.infer<typeof LockfileSourceSchema>;
export type LockfileEvidence = z.infer<typeof LockfileEvidenceSchema>;

export function lockfileJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(LockfileSchema, {
    target: 'draft-2020-12',
  }) as Record<string, unknown>;
}
