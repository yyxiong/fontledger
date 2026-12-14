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

export const ConflictMeta = z.object({
  type: ConflictType,
  // 差异点与适用版本/commit；normalize 会并入冲突规则的 conditions。
  note: z.string().min(1),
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

export const FontFileRecord = z.object({
  id: z.string().min(1),
  fontVersionId: z.string().min(1),
  filename: z.string().min(1),
  format: FontFormat,
  sourceUrl: z.string().optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  fileSize: z.number().int().nonnegative().nullable(),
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

export const ALL_SCHEMAS = {
  sources: SourceRecord,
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
