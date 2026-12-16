import { z } from 'zod';

export const VerificationStatus = z.enum([
  'official_verified',
  'community_submitted',
  'needs_review',
  'conflicting',
  'deprecated',
]);

export const RuleStatus = z.enum([
  'allowed',
  'restricted',
  'conditional',
  'unknown',
  'conflicting',
]);

export const UsageDimension = z.enum([
  'commercial_website',
  'logo_branding',
  'mobile_app',
  'desktop_software',
  'print',
  'merchandise',
  'video',
  'template',
  'modification',
  'redistribution',
  'standalone_resale',
]);

export const FontFormat = z.enum(['ttf', 'otf', 'woff', 'woff2', 'other']);

// 冲突分类见 datasets/imports/conflict-taxonomy.md；冲突是保留的事实，不是法律结论。
export const ConflictType = z.enum([
  'source_mismatch',
  'license_revision',
  'license_change',
  'additional_terms',
  'file_level',
]);

export const ConflictMateriality = z.enum(['substantive', 'non_substantive']);

export const ConflictMeta = z
  .object({
    type: ConflictType,
    // substantive 才升级为 conflicting；仅 license_revision 可显式标记为非实质性。
    materiality: ConflictMateriality.default('substantive'),
    // 差异点与适用版本/commit；normalize 会并入冲突规则的 conditions。
    note: z.string().min(1),
  })
  .superRefine((value, ctx) => {
    if (value.materiality === 'non_substantive' && value.type !== 'license_revision') {
      ctx.addIssue({
        code: 'custom',
        path: ['materiality'],
        message: 'non_substantive materiality is only allowed for license_revision',
      });
    }
  });

export const SourceType = z.enum([
  'official_site',
  'github_release',
  'official_repository',
  'package',
  'other',
]);

// 字体自身版本（nameID 5 / fontRevision）或 null；不得存放 commit hash。
const FontVersionString = z
  .string()
  .min(1)
  .regex(/^(?!\b[0-9a-f]{40}\b).+/i, 'version must be a font version, not a commit hash')
  .nullable();

export const LicenseCategory = z.enum([
  'open',
  'commercial',
  'proprietary',
  'custom',
  'unknown',
]);
export const TextStorage = z.enum(['stored', 'external_only', 'excerpt_only']);
export const Rights = z.enum(['own-cc0', 'third-party-original', 'link-only']);

export const SourceRecord = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  foundry: z.string().optional(),
  type: z.string().min(1),
  repositoryUrl: z.string().optional(),
  repoPath: z.string().optional(),
  pinnedCommit: z.string().nullable().optional(),
  // pinned commit 的提交日期（ISO 8601）；多版本家族用于确定版本先后。
  commitDate: z.string().optional(),
  licenseUrl: z.string().min(1),
  expectedLicense: z.string().optional(),
  officialUrl: z.string().optional(),
  // 字体自身版本（来自官方 release tag / 版本说明）；多版本家族每条 source 声明一个。
  version: z.string().nullable().optional(),
  // 同一来源的历史授权 revision URL（L5 冲突复核）；fetch 与当前 licenseUrl 一并抓取并关联证据。
  licenseHistory: z.array(z.string().min(1)).optional(),
  // 声明冲突类型与差异说明；仅当 licenseHistory 产生多个 contentHash 时生效。
  conflict: ConflictMeta.optional(),
  tags: z.array(z.string()).default([]),
});

export const CandidateRecord = z.object({
  id: z.string().min(1),
  sourceId: z.string().min(1),
  name: z.string().min(1),
  foundry: z.string().optional(),
  licenseUrl: z.string().min(1),
  repositoryUrl: z.string().optional(),
  officialUrl: z.string().optional(),
  // deep = curated 样本（逐文件存储、人工审核语义）；catalog = 批量导入的 OFL 目录。
  tier: z.enum(['deep', 'catalog']).optional(),
  // 字体自身版本未知时为 null；上游锚点放在 repositoryCommit。
  version: z.string().nullable().default(null),
  repositoryCommit: z.string().nullable().optional(),
  commitDate: z.string().optional(),
  expectedLicense: z.string().optional(),
  tags: z.array(z.string()).default([]),
  // queued = 自动发现待人工确认；confirmed = 进入 fetch/normalize 流水线；
  // dismissed = 人工否决（保留记录用于审计）。
  status: z.enum(['queued', 'confirmed', 'dismissed']).default('confirmed'),
  // fetch 阶段回填：同一内容 hash 只生成一条 evidence，可被多候选共享。
  evidenceIds: z.array(z.string()).optional(),
  // 从 source 继承的历史 revision URL；fetch 额外抓取以保留矛盾证据。
  licenseHistory: z.array(z.string().min(1)).optional(),
  // 从 source 继承的冲突类型与说明。
  conflict: ConflictMeta.optional(),
  discoveredAt: z.string().min(1),
});

export const EvidenceRecord = z.object({
  id: z.string().min(1),
  sourceId: z.string().min(1),
  sourceType: z.enum([
    'license_file',
    'official_documentation',
    'release_asset',
    'repository_file',
    'font_metadata',
    'other',
  ]),
  sourceUrl: z.string().min(1),
  finalUrl: z.string().optional(),
  sourceRevision: z.string().optional(),
  sourceFileName: z.string().optional(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  retrievedAt: z.string().min(1),
  verifiedAt: z.string().nullable(),
  verificationStatus: VerificationStatus,
  textStorage: TextStorage,
  excerpt: z.string().optional(),
  notes: z.string().optional(),
  rights: Rights,
  // 显式实体关联（多对多：同一 License 文本可服务多个版本）；
  // 与 Version.evidenceIds / UsageRule.evidenceIds 交叉校验。
  fontVersionIds: z.array(z.string()).optional(),
  fontFileIds: z.array(z.string()).optional(),
  licenseIds: z.array(z.string()).optional(),
});

export const FontFamilyRecord = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  normalizedName: z.string().min(1),
  foundry: z.string().optional(),
  officialUrl: z.string().optional(),
  repositoryUrl: z.string().optional(),
  aliases: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  tier: z.enum(['deep', 'catalog']).optional(),
  // Google Fonts 目录排序位（1 最靠前）；非 GF 家族可为空。
  popularity: z.number().int().positive().optional(),
  rights: Rights,
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export const AliasKind = z.enum([
  'variable_package',
  'icon_variant',
  'legacy_name',
  'vendor_alias',
]);

export const AliasRecord = z.object({
  alias: z.string().trim().min(1),
  family: z.string().trim().min(1),
  kind: AliasKind,
  sourceUrl: z
    .string()
    .min(1)
    .refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === 'https:';
      } catch {
        return false;
      }
    }, 'alias sourceUrl must be https'),
  note: z.string().trim().min(1),
});

export const FontVersionRecord = z.object({
  id: z.string().min(1),
  fontFamilyId: z.string().min(1),
  version: FontVersionString,
  repositoryCommit: z
    .string()
    .regex(/^[0-9a-f]{7,40}$/i)
    .nullable()
    .optional(),
  commitDate: z.string().optional(),
  releaseUrl: z.string().optional(),
  releasedAt: z.string().optional(),
  sourceType: SourceType,
  verificationStatus: VerificationStatus,
  // conflicting 版本必填（validate 强制）；记录冲突类型与差异说明。
  conflict: ConflictMeta.optional(),
  evidenceIds: z.array(z.string()),
  createdAt: z.string().min(1),
});

export const FontTechnicalAxis = z.object({
  tag: z.string().min(1),
  min: z.number().finite(),
  default: z.number().finite(),
  max: z.number().finite(),
});

export const FontTechnicalNamedInstance = z.object({
  name: z.string().min(1),
  coordinates: z.record(z.string(), z.number().finite()),
});

export const FontTechnicalProfile = z
  .object({
    schemaVersion: z.literal(1),
    parser: z.string().min(1),
    status: z.enum(['parsed', 'failed']),
    unitsPerEm: z.number().int().positive().nullable(),
    glyphCount: z.number().int().nonnegative().nullable(),
    xHeight: z.number().finite().nullable(),
    capHeight: z.number().finite().nullable(),
    ascender: z.number().finite().nullable(),
    descender: z.number().finite().nullable(),
    lineGap: z.number().finite().nullable(),
    fsType: z.number().int().min(0).max(0xffff).nullable(),
    tables: z.array(z.string()).nullable(),
    features: z.array(z.string()).nullable(),
    axes: z.array(FontTechnicalAxis).nullable(),
    namedInstances: z.array(FontTechnicalNamedInstance).nullable(),
    error: z.string().min(1).nullable(),
  })
  .superRefine((value, ctx) => {
    if (value.status === 'failed') {
      if (!value.error) {
        ctx.addIssue({
          code: 'custom',
          path: ['error'],
          message: 'failed technical profile requires error',
        });
      }
      const nullFields = [
        'unitsPerEm',
        'glyphCount',
        'xHeight',
        'capHeight',
        'ascender',
        'descender',
        'lineGap',
        'fsType',
        'tables',
        'features',
        'axes',
        'namedInstances',
      ] as const;
      for (const field of nullFields) {
        if (value[field] !== null) {
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message: `failed technical profile requires ${field} to be null`,
          });
        }
      }
    } else if (value.error !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['error'],
        message: 'parsed technical profile requires error to be null',
      });
    }
  });

export const FontFileRecord = z.object({
  id: z.string().min(1),
  fontVersionId: z.string().min(1),
  filename: z.string().min(1),
  format: FontFormat,
  sourceUrl: z.string().optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  fileSize: z.number().int().nonnegative().nullable(),
  technical: FontTechnicalProfile,
});

export const LicenseRecord = z.object({
  id: z.string().min(1),
  canonicalName: z.string().min(1),
  spdxId: z.string().nullable(),
  licenseRef: z
    .string()
    .regex(/^LicenseRef-[A-Za-z0-9.-]+$/)
    .optional(),
  category: LicenseCategory,
  officialUrl: z.string().optional(),
  redistributionPolicy: z.enum([
    'redistributable',
    'link_only',
    'restricted',
    'unknown',
  ]),
  textHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  textStorage: TextStorage,
  rights: Rights,
});

export const UsageRuleRecord = z.object({
  id: z.string().min(1),
  fontVersionId: z.string().min(1),
  // 可选：文件级规则优先于版本级规则；引用必须属于同一版本。
  fontFileId: z.string().min(1).optional(),
  licenseId: z.string().min(1),
  dimension: UsageDimension,
  status: RuleStatus,
  conditions: z.array(z.string()),
  evidenceIds: z.array(z.string()),
  ruleVersion: z.string().min(1),
  reviewedAt: z.string().nullable(),
});

export const CorrectionRecord = z.object({
  id: z.string().regex(/^corr_\d+$/),
  issueNumber: z.number().int().positive(),
  issueUrl: z.string().regex(/^https:\/\/[^\s]+$/),
  submittedBy: z.string().min(1),
  submittedAt: z.string().min(1),
  familyId: z.string().min(1),
  versionId: z.string().min(1).nullable(),
  candidateId: z.string().min(1),
  correctionType: z.literal('evidence_link'),
  currentEvidenceUrl: z.string().regex(/^https:\/\/[^\s]+$/).nullable(),
  sourceUrl: z.string().regex(/^https:\/\/[^\s]+$/),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  expectedSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  evidenceId: z.string().min(1),
  status: z.enum(['applied', 'duplicate']),
  conflictAdded: z.boolean(),
  conflict: ConflictMeta.nullable(),
  expectedText: z.string().nullable(),
  note: z.string().nullable(),
  appliedAt: z.string().min(1),
});

export const ManifestRecord = z.object({
  schemaVersion: z.string().min(1),
  pipelineVersion: z.string().min(1),
  lastCleanedAt: z.string().nullable(),
  // 数据集内容聚合 hash；内容不变时 lastCleanedAt 保持不变（可复现输出）。
  datasetHash: z.string().optional(),
  // B7 指标：D1 来源可追溯占比、D2 版本绑定占比、D2b 文件级绑定占比。
  metrics: z
    .object({
      d1SourceTraceability: z.number().min(0).max(1),
      d2VersionBinding: z.number().min(0).max(1),
      // deep 版本中至少有一个 FontFile 记录的比例。
      d2bFileBinding: z.number().min(0).max(1).optional(),
      // D9：漂移检测 → 解决的日中位天数（仅统计已解决事件；无事件时为 null）。
      d9DriftResolutionDays: z.number().nonnegative().nullable().optional(),
      d9ResolvedDriftEvents: z.number().int().nonnegative().optional(),
      d9OpenDriftEvents: z.number().int().nonnegative().optional(),
    })
    .optional(),
  sourcesPinned: z.number().int().nonnegative(),
  records: z.record(z.string(), z.number().int().nonnegative()),
  notes: z.string().optional(),
});

const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);

export const PendingChangeRecord = z.object({
  sourceId: z.string().min(1),
  pinned: z.string().nullable(),
  latest: z.string().nullable(),
  needsPin: z.boolean(),
  detectedAt: z.string().min(1),
  url: z.string(),
});

export const LicenseHashWatchRecord = z.object({
  sourceId: z.string().min(1),
  url: z.string(),
  knownHashes: z.array(Sha256Hex),
  currentHash: Sha256Hex.nullable(),
  normalizedHash: Sha256Hex.nullable(),
  changed: z.boolean(),
  linkStatus: z.enum(['ok', 'unavailable']),
  consecutiveFailures: z.number().int().nonnegative(),
  detail: z.string().optional(),
  checkedAt: z.string().min(1),
});

export const ReleaseWatchRecord = z.object({
  sourceId: z.string().min(1),
  repo: z.string().min(1),
  lastSeenTag: z.string().nullable(),
  latestTag: z.string().nullable(),
  newRelease: z.boolean(),
  checkedAt: z.string().min(1),
});

export const DriftEventRecord = z.object({
  sourceId: z.string().min(1),
  kind: z.enum(['commit', 'license_hash']),
  firstDetectedAt: z.string().min(1),
  lastSeenAt: z.string().min(1),
  resolvedAt: z.string().min(1).nullable(),
  detail: z.string().optional(),
});

export const ConflictLicenseDiffSummary = z.object({
  queueItemId: z.string().regex(/^ldq_[a-f0-9]{16}$/),
  diffId: z.string().regex(/^diff_[a-f0-9]{16}$/),
  changeTypes: z.array(z.string().min(1)).min(1),
  affectedDimensions: z.array(z.string().min(1)),
  changedClauses: z.number().int().nonnegative(),
  textSimilarity: z.number().min(0).max(1),
  formattingOnly: z.boolean(),
  wordingGate: z.literal('pending_legal_review'),
});

export const ConflictChangeRecord = z.object({
  sourceId: z.string().min(1),
  versionId: z.string().min(1),
  familyId: z.string().min(1),
  familyName: z.string().min(1),
  type: ConflictType,
  note: z.string().min(1),
  evidenceIds: z.array(z.string().min(1)),
  hashes: z.array(Sha256Hex),
  // EXT-02：条款级 diff 回流到冲突记录的摘要（仅事实性文本变化与涉及维度）。
  licenseDiff: ConflictLicenseDiffSummary.optional(),
});

export const CHANGE_SCHEMAS = {
  pending: PendingChangeRecord,
  'license-hashes': LicenseHashWatchRecord,
  releases: ReleaseWatchRecord,
  'drift-events': DriftEventRecord,
  conflicts: ConflictChangeRecord,
} as const;

export const DiscoverCacheRecord = z.object({
  commit: z.string().min(1),
  etag: z.string().nullable(),
  paths: z.array(z.string().min(1)),
  scannedAt: z.string().min(1),
});

export const GfFamilyMetaRecord = z.object({
  name: z.string().min(1),
  officialUrl: z.string().min(1),
  popularity: z.number().int().nonnegative().optional(),
  tags: z.array(z.string()),
});

export const GfMetadataRecord = z.object({
  source: z.string().min(1),
  fetchedAt: z.string().min(1),
  families: z.record(z.string(), GfFamilyMetaRecord),
  unmatched: z.array(z.string()),
});

export const FetchErrorRecord = z.object({
  sourceId: z.string().min(1),
  candidateId: z.string().min(1),
  candidateName: z.string().min(1),
  url: z.string().min(1),
  error: z.string(),
});

export const FetchReportRecord = z.object({
  generatedAt: z.string().min(1),
  requestedUrls: z.number().int().nonnegative(),
  fetchedUrls: z.number().int().nonnegative(),
  newEvidence: z.number().int().nonnegative(),
  skippedCandidates: z.number().int().nonnegative(),
  demoted: z.array(z.object({ candidateId: z.string().min(1), name: z.string().min(1) })),
  errors: z.array(FetchErrorRecord),
});

export const FileImportFailureRecord = z.object({
  versionId: z.string(),
  family: z.string().min(1),
  reason: z.string().min(1),
});

export const FileImportReportRecord = z.object({
  generatedAt: z.string().min(1),
  versionsProcessed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  recordsWritten: z.number().int().nonnegative(),
  recordsTotal: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  failures: z.array(FileImportFailureRecord),
});

export const PromotionReportRecord = z.object({
  generatedAt: z.string().min(1),
  batch: z.union([z.string(), z.number()]),
  promoted: z.number().int().nonnegative(),
  promotedIds: z.array(z.string().min(1)),
  eligible: z.number().int().nonnegative(),
  remainingQueued: z.number().int().nonnegative(),
  skipped: z.record(z.string(), z.number().int().nonnegative()),
  unmatched: z.array(z.string()),
});

export const IMPORT_SCHEMAS = {
  'discover-cache': DiscoverCacheRecord,
  'fetch-errors': z.array(FetchErrorRecord),
  'fetch-report': FetchReportRecord,
  'file-import-report': FileImportReportRecord,
  'gf-metadata': GfMetadataRecord,
  'promotion-report': PromotionReportRecord,
} as const;

export const ReviewEventRecord = z.object({
  id: z.string().regex(/^rev_[a-f0-9]{16}$/),
  familyId: z.string().min(1).nullable(),
  versionId: z.string().min(1).nullable(),
  date: z.string().min(1),
  source: z.enum(['upstream', 'community', 'maintainer']),
  kind: z.enum([
    'version_record',
    'conflict',
    'pending_change',
    'drift',
    'release',
    'correction',
  ]),
  summary: z.string().min(1),
  status: z.enum(['pending', 'accepted', 'rejected']),
  evidenceIds: z.array(z.string().min(1)).default([]),
  issueUrl: z.string().regex(/^https:\/\/[^\s]+$/).nullable(),
  pullRequestUrl: z.string().regex(/^https:\/\/[^\s]+$/).nullable(),
  reviewer: z.string().min(1).nullable(),
  reason: z.string().min(1).nullable(),
  origin: z.enum(['generated', 'recorded']).optional(),
});

export const HistoryMonitorSnapshotRecord = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  generatedAt: z.string().min(1),
  sourcesChecked: z.number().int().nonnegative(),
  pendingSources: z.number().int().nonnegative(),
  licenseChanges: z.number().int().nonnegative(),
  unavailableLinks: z.number().int().nonnegative(),
  newReleases: z.number().int().nonnegative(),
  openDriftEvents: z.number().int().nonnegative(),
  resolvedDriftEvents: z.number().int().nonnegative(),
  emptyKnownHashes: z.number().int().nonnegative(),
  transientFailures: z.number().int().nonnegative(),
});

const HistoryTimestamp = z
  .string()
  .min(1)
  .refine((value) => Number.isFinite(Date.parse(value)), { message: 'invalid ISO timestamp' });

export const HistoryRuleStatusCountsRecord = z.object({
  allowed: z.number().int().nonnegative(),
  conditional: z.number().int().nonnegative(),
  restricted: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
  conflicting: z.number().int().nonnegative(),
});

export const HistoryFamilySnapshotRecord = z.object({
  familyId: z.string().min(1),
  versionCount: z.number().int().nonnegative(),
  latestVersionAt: HistoryTimestamp.nullable(),
  evidenceCount: z.number().int().nonnegative(),
  lastEvidenceAt: HistoryTimestamp.nullable(),
  lastVerifiedAt: HistoryTimestamp.nullable(),
  licenseSnapshotHashes: z.array(Sha256Hex),
  ruleStatusCounts: HistoryRuleStatusCountsRecord,
  openConflictCount: z.number().int().nonnegative(),
  oldestOpenConflictAt: HistoryTimestamp.nullable(),
  pendingCount: z.number().int().nonnegative(),
  correctionSubmittedCount: z.number().int().nonnegative(),
  correctionAppliedCount: z.number().int().nonnegative(),
});

export const HistoryReleaseSnapshotRecord = z.object({
  schemaVersion: z.literal(1),
  release: z.string().regex(/^data-v[0-9][0-9A-Za-z.-]*$/),
  datasetSha256: Sha256Hex,
  generatedAt: HistoryTimestamp,
  families: z.array(HistoryFamilySnapshotRecord),
});

export const HistoryArtifactRecord = z.object({
  schemaVersion: z.literal(1),
  dataSince: HistoryTimestamp.nullable(),
  generatedAt: HistoryTimestamp.nullable(),
  releases: z.array(HistoryReleaseSnapshotRecord),
});

export const ALL_SCHEMAS = {
  sources: SourceRecord,
  aliases: AliasRecord,
  candidates: CandidateRecord,
  evidence: EvidenceRecord,
  families: FontFamilyRecord,
  versions: FontVersionRecord,
  files: FontFileRecord,
  licenses: LicenseRecord,
  'usage-rules': UsageRuleRecord,
  corrections: CorrectionRecord,
  manifest: ManifestRecord,
} as const;
