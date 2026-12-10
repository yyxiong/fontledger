import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ALL_SCHEMAS } from './schema.js';
import type {
  Candidate,
  Evidence,
  Family,
  FontFile,
  License,
  Manifest,
  Source,
  UsageRule,
  Version,
} from './types.js';
import {
  getDataDir,
  readJson,
  safeFetchText,
  sha256,
  stableId,
  stableStringify,
  writeJson,
  licenseDefinitionUrl,
} from './util.js';

const COLLECTIONS = [
  'candidates',
  'evidence',
  'families',
  'versions',
  'files',
  'licenses',
  'usage-rules',
] as const;

const now = (): string => new Date().toISOString();

/** 从 raw.githubusercontent.com URL 中解析 commit revision（owner/repo/revision/path）。 */
function rawRevisionFromUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== 'raw.githubusercontent.com') return undefined;
    const revision = parsed.pathname.split('/')[3];
    return revision && /^[0-9a-f]{7,40}$/i.test(revision) ? revision : undefined;
  } catch {
    return undefined;
  }
}

type ConditionMap = Record<string, { status: UsageRule['status']; conditions: string[] }>;

const OFL_TEMPLATE: ConditionMap = {
  commercial_website: { status: 'allowed', conditions: ['Subject to OFL-1.1 and Reserved Font Names.'] },
  logo_branding: { status: 'allowed', conditions: ['Subject to OFL-1.1 and Reserved Font Names.'] },
  mobile_app: { status: 'allowed', conditions: ['Subject to OFL-1.1 and Reserved Font Names.'] },
  desktop_software: { status: 'allowed', conditions: ['Subject to OFL-1.1 and Reserved Font Names.'] },
  print: { status: 'allowed', conditions: ['Subject to OFL-1.1 and Reserved Font Names.'] },
  merchandise: { status: 'allowed', conditions: ['Subject to OFL-1.1 and Reserved Font Names.'] },
  video: { status: 'allowed', conditions: ['Subject to OFL-1.1 and Reserved Font Names.'] },
  template: { status: 'allowed', conditions: ['Subject to OFL-1.1 and Reserved Font Names.'] },
  modification: { status: 'allowed', conditions: ['Modified versions must respect Reserved Font Names and remain under OFL-1.1.'] },
  redistribution: {
    status: 'conditional',
    conditions: [
      'Include copyright and license notices with any font software redistribution.',
      'Modified versions must not use Reserved Font Names.',
      'The font software cannot be sold by itself.',
    ],
  },
  standalone_resale: {
    status: 'restricted',
    conditions: ['OFL-1.1 prohibits selling the font software by itself.'],
  },
};

const DIMENSIONS = Object.keys(OFL_TEMPLATE);

async function listJson(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => join(dir, entry.name))
      .sort();
  } catch {
    return [];
  }
}

async function mkdirCompat(dir: string): Promise<void> {
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dir, { recursive: true });
}

async function loadCollection<T>(name: (typeof COLLECTIONS)[number]): Promise<T[]> {
  const files = await listJson(join(getDataDir(), name));
  const out: T[] = [];
  for (const file of files) out.push(await readJson<T>(file));
  return out;
}

export async function discover(): Promise<void> {
  const sources = await readJson<Source[]>(join(getDataDir(), 'sources.json'));
  let existing: Candidate[] = [];
  try {
    existing = await readJson<Candidate[]>(join(getDataDir(), 'imports', 'candidates.json'));
  } catch {
    // 首次运行没有候选文件
  }
  const previousDiscoveredAt = new Map(existing.map((item) => [item.id, item.discoveredAt]));
  const previousStatus = new Map(existing.map((item) => [item.id, item.status]));
  // curated 来源的 evidenceIds 必须按 sourceId 保留：pin 前进后 candidate id 会变，
  // 若随重建丢弃旧 revision 证据，真实冲突会退化为无冲突（L5 回退）。
  const previousEvidence = new Map<string, Set<string>>();
  for (const item of existing) {
    if (item.sourceId === 'tree-scan') continue;
    const ids = previousEvidence.get(item.sourceId) ?? new Set<string>();
    for (const id of item.evidenceIds ?? []) ids.add(id);
    previousEvidence.set(item.sourceId, ids);
  }
  const candidates: Candidate[] = sources.map((source) => {
    const id = stableId('cand', [source.id, source.pinnedCommit ?? source.licenseUrl]);
    const carriedEvidence = previousEvidence.get(source.id);
    return {
      id,
      sourceId: source.id,
      name: source.name,
      foundry: source.foundry,
      licenseUrl: source.licenseUrl,
      repositoryUrl: source.repositoryUrl,
      version: source.version ?? null,
      repositoryCommit: source.pinnedCommit ?? null,
      expectedLicense: source.expectedLicense,
      tags: source.tags ?? [],
      status: previousStatus.get(id) ?? 'confirmed',
      discoveredAt: previousDiscoveredAt.get(id) ?? now(),
      ...(carriedEvidence?.size ? { evidenceIds: [...carriedEvidence].sort() } : {}),
      ...(source.licenseHistory?.length ? { licenseHistory: source.licenseHistory } : {}),
    };
  });

  // 上游发现：Git Trees API 递归扫描含 OFL 目录的仓库（如 google/fonts）。
  // 以 curated 来源的 pinned commit 为扫描锚点，保证结果可复现。
  const scanSource = sources.find(
    (source) =>
      source.pinnedCommit &&
      source.repositoryUrl?.includes('github.com/') &&
      source.repoPath?.startsWith('ofl/'),
  );
  if (scanSource) {
    const [, owner, repo] = new URL(scanSource.repositoryUrl!).pathname.split('/');
    const commit = scanSource.pinnedCommit!;
    // 既有自动发现候选全部保留（status/discoveredAt 不丢），并把锚点刷新到当前 pin。
    const carried = existing
      .filter((item) => item.sourceId === 'tree-scan')
      .map((item) => {
        const match = item.licenseUrl.match(/\/(ofl\/[^/]+\/OFL\.txt)$/i);
        if (!match) return item;
        return {
          ...item,
          licenseUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${commit}/${match[1]}`,
          repositoryCommit: commit,
        };
      });
    candidates.push(...carried);

    const treeUrl = `https://api.github.com/repos/${owner}/${repo}/git/trees/${commit}?recursive=1`;
    const githubHeaders = {
      accept: 'application/vnd.github+json',
      ...(process.env.GITHUB_TOKEN
        ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` }
        : {}),
    };
    const cachePath = join(getDataDir(), 'imports', 'discover-cache.json');
    let cache: { commit: string; etag: string | null; paths: string[]; scannedAt: string } | null = null;
    try {
      cache = await readJson(cachePath);
    } catch {
      // 无缓存时全量拉取
    }

    function parseTree(text: string): string[] {
      const parsed = JSON.parse(text) as { truncated?: boolean; tree?: Array<{ path?: string }> };
      if (parsed.truncated) {
        console.warn('discover: tree response truncated; results may be incomplete');
      }
      return (parsed.tree ?? [])
        .map((entry) => entry.path ?? '')
        .filter((path) => /^ofl\/[^/]+\/OFL\.txt$/.test(path))
        .sort();
    }

    let paths: string[] | null = null;
    let etag: string | null = null;
    if (cache?.commit === commit && cache.etag) {
      // 条件请求：命中 304 时复用缓存路径列表，省流量且保持输出稳定。
      try {
        const result = await safeFetchText(treeUrl, {
          headers: { ...githubHeaders, 'if-none-match': cache.etag },
          allowNotModified: true,
        });
        if (result.notModified) {
          paths = cache.paths;
        } else {
          paths = parseTree(result.text);
          etag = result.etag;
        }
      } catch (error) {
        console.warn(
          `discover: conditional tree request failed (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }
    if (!paths) {
      try {
        // 递归树 JSON（全仓 ~15000 条目）较大，放宽读取上限；仍是元数据而非二进制。
        const result = await safeFetchText(treeUrl, { headers: githubHeaders, maxBytes: 20_000_000 });
        paths = parseTree(result.text);
        etag = result.etag;
      } catch (error) {
        console.warn(
          `discover: tree scan failed (${error instanceof Error ? error.message : String(error)}); no upstream candidates this run`,
        );
      }
    }

    if (paths) {
      // 路径列表未变化时不重写 cache（etag/scannedAt 不稳定会造成 bot PR 噪音）。
      const unchanged = cache?.commit === commit && stableStringify(cache.paths) === stableStringify(paths);
      if (!unchanged) {
        await writeJson(cachePath, {
          commit,
          etag: etag ?? cache?.etag ?? null,
          paths,
          scannedAt: now(),
        });
      }
      // 已知家族：curated 来源 + 既有候选（含人工确认过的发现项），避免重复候选。
      const known = new Set<string>(
        sources.map((source) => source.repoPath?.toLowerCase()).filter((p): p is string => Boolean(p)),
      );
      for (const item of existing) {
        const match = item.licenseUrl.match(/\/(ofl\/[^/]+)\/OFL\.txt/i);
        if (match) known.add(match[1].toLowerCase());
      }
      const discovered = paths
        .filter((path) => !known.has(path.slice(0, path.lastIndexOf('/')).toLowerCase()))
        .map((path): Candidate => {
          const slug = path.split('/')[1];
          const id = stableId('cand', ['tree-scan', path]);
          return {
            id,
            sourceId: 'tree-scan',
            name: slug,
            licenseUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${commit}/${path}`,
            repositoryUrl: `https://github.com/${owner}/${repo}`,
            version: null,
            repositoryCommit: commit,
            expectedLicense: 'OFL-1.1',
            tags: [`${owner}/${repo}`, 'discovered'],
            // 人工已确认/否决的状态不因重跑被降级。
            status: previousStatus.get(id) ?? 'queued',
            discoveredAt: previousDiscoveredAt.get(id) ?? now(),
          };
        });
      candidates.push(...discovered);
      console.log(
        `discover: ${discovered.length} new candidate(s) from ${owner}/${repo} tree scan at ${commit.slice(0, 12)}`,
      );
    }
  }

  await writeJson(join(getDataDir(), 'imports', 'candidates.json'), candidates);
  console.log(`discover: ${candidates.length} candidates → datasets/imports/candidates.json`);
}

export async function fetch(): Promise<void> {
  const candidatesPath = join(getDataDir(), 'imports', 'candidates.json');
  const candidates = await readJson<Candidate[]>(candidatesPath);
  // queued（自动发现待审）/ dismissed（人工否决）不进入抓取；回写时保留原状态。
  const active = candidates.filter((item) => (item.status ?? 'confirmed') === 'confirmed');
  const errors: Array<{ sourceId: string; url: string; error: string }> = [];
  const seen = new Map<string, Evidence>();

  for (const candidate of active) {
    // 当前 revision + 声明的历史 revision 都抓取；同一来源的多份 hash 会在 normalize 里生成 conflicting。
    const urls = [candidate.licenseUrl, ...(candidate.licenseHistory ?? [])];
    const evidenceIds = [...(candidate.evidenceIds ?? [])];
    for (const url of urls) {
      const isHistory = url !== candidate.licenseUrl;
      try {
        const result = await safeFetchText(url);
        const id = `ev_${result.sha256.slice(0, 24)}`;
        let evidence = seen.get(id);
        if (!evidence) {
          const evidencePath = join(getDataDir(), 'evidence', `${id}.json`);
          try {
            evidence = await readJson<Evidence>(evidencePath);
          } catch {
            evidence = {
              id,
              sourceId: candidate.sourceId,
              sourceType: 'license_file',
              sourceUrl: url,
              finalUrl: result.finalUrl,
              sourceRevision: isHistory
                ? rawRevisionFromUrl(url)
                : candidate.repositoryCommit ?? rawRevisionFromUrl(url),
              contentHash: result.sha256,
              retrievedAt: result.fetchedAt,
              verifiedAt: null,
              verificationStatus: 'community_submitted',
              textStorage: 'external_only',
              notes: isHistory
                ? `Historical license revision declared in source.licenseHistory (${result.contentType ?? 'unknown content-type'}); full text not stored by default.`
                : `Fetched ${result.contentType ?? 'unknown content-type'}; full text not stored by default.`,
              rights: 'third-party-original',
              fontVersionIds: [],
              fontFileIds: [],
              licenseIds: [],
            };
          }
          seen.set(id, evidence);
        }
        if (!evidenceIds.includes(id)) evidenceIds.push(id);
        console.log(
          `fetch: ${candidate.sourceId}${isHistory ? ' [history]' : ''} → ${result.sha256.slice(0, 12)}`,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push({ sourceId: candidate.sourceId, url, error: message });
        console.warn(
          `fetch FAILED ${candidate.sourceId}${isHistory ? ' [history]' : ''}: ${message}`,
        );
      }
    }
    if (evidenceIds.length) candidate.evidenceIds = evidenceIds;
  }

  for (const item of seen.values()) {
    await writeJson(join(getDataDir(), 'evidence', `${item.id}.json`), item);
  }
  await writeJson(candidatesPath, candidates);
  await writeJson(join(getDataDir(), 'imports', 'fetch-errors.json'), errors);
  console.log(`fetch: ${seen.size} evidence, ${errors.length} errors`);
}

export async function normalize(): Promise<void> {
  const candidates = (await readJson<Candidate[]>(join(getDataDir(), 'imports', 'candidates.json')))
    // 只对进入流水线（confirmed，旧数据无 status 视为 confirmed）的候选建记录。
    .filter((item) => (item.status ?? 'confirmed') === 'confirmed');
  const evidence = await loadCollection<Evidence>('evidence');

  // 重建前读取现有记录：内容未变的记录保留时间戳，保证同输入同输出。
  const previousFamilies = new Map((await loadCollection<Family>('families')).map((r) => [r.id, r]));
  const previousVersions = new Map((await loadCollection<Version>('versions')).map((r) => [r.id, r]));
  const previousLicenses = new Map((await loadCollection<License>('licenses')).map((r) => [r.id, r]));

  const bySource = new Map<string, Evidence[]>();
  for (const item of evidence) {
    const list = bySource.get(item.sourceId) ?? [];
    list.push(item);
    bySource.set(item.sourceId, list);
  }

  const families = new Map<string, Family>();
  const versions = new Map<string, Version>();
  const licenses = new Map<string, License>();
  const rules: UsageRule[] = [];
  const conflicts: Array<{ sourceId: string; hashes: string[] }> = [];
  const timestamp = now();

  // 内容未变时保留旧时间戳（createdAt/updatedAt 不参与比较）。
  // 仅对本身携带时间字段的记录类型生效（License 无时间字段）。
  function withStableTimestamp<T extends { id: string }>(
    next: T,
    previous: Map<string, T> | undefined,
  ): T {
    const prev = previous?.get(next.id);
    if (!prev) return next;
    const comparable = (record: T): string => {
      const copy = { ...record } as Record<string, unknown>;
      delete copy.createdAt;
      delete copy.updatedAt;
      return stableStringify(copy);
    };
    const unchanged = comparable(prev) === comparable(next);
    const result = { ...next } as Record<string, unknown>;
    if ('createdAt' in next || 'createdAt' in (prev as Record<string, unknown>)) {
      result.createdAt = (prev as Record<string, unknown>).createdAt ?? timestamp;
    }
    if ('updatedAt' in next || 'updatedAt' in (prev as Record<string, unknown>)) {
      result.updatedAt = unchanged
        ? (prev as Record<string, unknown>).updatedAt
        : timestamp;
    }
    return result as T;
  }

  for (const candidate of candidates) {
    const familyId = stableId('fam', [candidate.name.toLowerCase()]);
    // commit 是上游锚点，不是字体版本；同一 commit 下同一版本只生成一条 Version。
    const versionKey = candidate.version ?? `commit:${candidate.repositoryCommit ?? candidate.licenseUrl}`;
    const versionId = stableId('ver', [familyId, versionKey]);
    const licenseName = candidate.expectedLicense ?? 'unknown';
    const spdxId = /^[A-Za-z0-9.-]+$/.test(licenseName) && licenseName !== 'unknown'
      ? licenseName
      : null;
    const licenseId = stableId('lic', [spdxId ?? licenseName]);
    // 优先使用 fetch 回填的候选级关联；旧数据回退到按 sourceId 匹配。
    const sourceEvidence = candidate.evidenceIds?.length
      ? evidence.filter((item) => candidate.evidenceIds!.includes(item.id))
      : bySource.get(candidate.sourceId) ?? [];
    const hashes = [...new Set(sourceEvidence.map((item) => item.contentHash))];
    const isConflict = hashes.length > 1;
    if (isConflict) {
      conflicts.push({ sourceId: candidate.sourceId, hashes: hashes.sort() });
    }

    families.set(familyId, withStableTimestamp(
      {
        id: familyId,
        name: candidate.name,
        normalizedName: candidate.name.toLowerCase(),
        foundry: candidate.foundry,
        officialUrl: undefined,
        repositoryUrl: candidate.repositoryUrl,
        aliases: [],
        tags: candidate.tags ?? [],
        rights: 'own-cc0',
        createdAt: timestamp,
        updatedAt: timestamp,
      } satisfies Family,
      previousFamilies,
    ));

    versions.set(versionId, withStableTimestamp(
      {
        id: versionId,
        fontFamilyId: familyId,
        version: candidate.version ?? null,
        repositoryCommit: candidate.repositoryCommit ?? null,
        sourceType: 'official_repository',
        verificationStatus: isConflict ? 'conflicting' : 'needs_review',
        evidenceIds: sourceEvidence.map((item) => item.id),
        createdAt: timestamp,
      } satisfies Version,
      previousVersions,
    ));

    licenses.set(licenseId, withStableTimestamp(
      {
        id: licenseId,
        canonicalName: licenseName,
        spdxId,
        ...(spdxId ? {} : { licenseRef: `LicenseRef-${licenseName.replace(/[^A-Za-z0-9.-]/g, '-')}` }),
        category: licenseName.startsWith('OFL') ? 'open' : spdxId ? 'open' : 'unknown',
        redistributionPolicy: licenseName.startsWith('OFL') ? 'redistributable' : 'unknown',
        officialUrl: licenseDefinitionUrl(spdxId),
        // 标准 License 的定义文本 hash 不属于任何家族来源；来源 hash 留在 Evidence。
        textHash: null,
      textStorage: 'external_only',
      rights: 'own-cc0',
    } satisfies License,
    previousLicenses,
    ));

    // 没有真实字体元数据时不生成占位 File 记录；File 由字体扫描/显式导入产生。

    const useTemplate = licenseName.startsWith('OFL') && !isConflict && sourceEvidence.length > 0;
    for (const dimension of DIMENSIONS) {
      const template = useTemplate
        ? OFL_TEMPLATE[dimension]
        : isConflict
          // 冲突是一等状态：不允许推断为允许/禁止，等人工复核（validate 要求 ≥2 证据）。
          ? ({ status: 'conflicting' as const, conditions: [] as string[] })
          : { status: 'unknown' as const, conditions: [] as string[] };
      rules.push({
        id: stableId('rule', [versionId, dimension]),
        fontVersionId: versionId,
        licenseId,
        dimension: dimension as UsageRule['dimension'],
        status: template.status,
        conditions: template.conditions,
        evidenceIds: sourceEvidence.map((item) => item.id),
        ruleVersion: useTemplate ? 'ofl-v1' : isConflict ? 'conflict-v1' : 'unknown-v1',
        reviewedAt: null,
      });
    }

    for (const item of sourceEvidence) {
      item.fontVersionIds = [...new Set([...(item.fontVersionIds ?? []), versionId])].sort();
      item.licenseIds = [...new Set([...(item.licenseIds ?? []), licenseId])].sort();
    }
  }

  // Evidence 被多个候选共享时，需要把新增关联持久化（append-only 内容字段不变）。
  for (const item of evidence) {
    await writeJson(join(getDataDir(), 'evidence', `${item.id}.json`), item);
  }

  // families/versions/licenses/usage-rules 由 normalize 全量重建：
  // 先清除旧记录（含孤儿），再写入当前集合；evidence 保持 append-only 不动。
  const REBUILT = ['families', 'versions', 'licenses', 'usage-rules'] as const;
  const { rm } = await import('node:fs/promises');
  for (const name of REBUILT) {
    await rm(join(getDataDir(), name), { recursive: true, force: true });
    await mkdirCompat(join(getDataDir(), name));
  }
  for (const [id, item] of families) await writeJson(join(getDataDir(), 'families', `${id}.json`), item);
  for (const [id, item] of versions) await writeJson(join(getDataDir(), 'versions', `${id}.json`), item);
  for (const [id, item] of licenses) await writeJson(join(getDataDir(), 'licenses', `${id}.json`), item);
  for (const item of rules) await writeJson(join(getDataDir(), 'usage-rules', `${item.id}.json`), item);
  await writeJson(join(getDataDir(), 'changes', 'conflicts.json'), conflicts);

  const manifest = await readJson<Manifest>(join(getDataDir(), 'manifest.json'));
  const datasetHash = sha256(
    stableStringify([
      [...families.values()].sort((a, b) => a.id.localeCompare(b.id)),
      [...versions.values()].sort((a, b) => a.id.localeCompare(b.id)),
      [...licenses.values()].sort((a, b) => a.id.localeCompare(b.id)),
      [...rules].sort((a, b) => a.id.localeCompare(b.id)),
    ]),
  );
  // 内容未变时不更新 lastCleanedAt：同输入重跑 manifest 输出也不变。
  if (manifest.datasetHash !== datasetHash) {
    manifest.datasetHash = datasetHash;
    manifest.lastCleanedAt = timestamp;
  }
  manifest.sourcesPinned = candidates.filter(
    (item) => (item.repositoryCommit ?? item.version) !== null,
  ).length;
  manifest.records = {
    families: families.size,
    versions: versions.size,
    files: 0,
    licenses: licenses.size,
    evidence: evidence.length,
    usageRules: rules.length,
  };
  await writeJson(join(getDataDir(), 'manifest.json'), manifest);

  console.log(
    `normalize: ${families.size} families, ${versions.size} versions, ${licenses.size} licenses, ${rules.length} rules, ${conflicts.length} conflicts`,
  );
}

export async function validate(): Promise<{ ok: boolean; errors: string[] }> {
  const errors: string[] = [];
  const collections: Record<string, unknown[]> = {};

  for (const name of COLLECTIONS) {
    const files = await listJson(join(getDataDir(), name));
    const seen = new Set<string>();
    collections[name] = [];
    for (const file of files) {
      const raw = await readFile(file, 'utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        errors.push(`${file}: invalid JSON (${String(error)})`);
        continue;
      }
      const schema = ALL_SCHEMAS[name];
      const result = schema.safeParse(parsed);
      if (!result.success) {
        errors.push(`${file}: schema error: ${result.error.issues.map((i) => i.message).join('; ')}`);
        continue;
      }
      const id = (parsed as { id?: string }).id;
      if (id) {
        if (seen.has(id)) errors.push(`${name}: duplicate id ${id}`);
        seen.add(id);
      }
      if (stableStringify(parsed) !== raw) {
        errors.push(`${file}: not deterministic (run normalize to rewrite)`);
      }
      collections[name].push(parsed);
    }
  }

  const families = collections.families as Family[];
  const versions = collections.versions as Version[];
  const licenses = collections.licenses as License[];
  const evidence = collections.evidence as Evidence[];
  const rules = collections['usage-rules'] as UsageRule[];
  const familyIds = new Set(families.map((item) => item.id));
  const versionIds = new Set(versions.map((item) => item.id));
  const licenseIds = new Set(licenses.map((item) => item.id));
  const evidenceIds = new Set(evidence.map((item) => item.id));

  for (const version of versions) {
    if (!familyIds.has(version.fontFamilyId)) {
      errors.push(`version ${version.id}: missing family ${version.fontFamilyId}`);
    }
    for (const id of version.evidenceIds) {
      if (!evidenceIds.has(id)) errors.push(`version ${version.id}: missing evidence ${id}`);
    }
  }
  for (const rule of rules) {
    if (!versionIds.has(rule.fontVersionId)) errors.push(`rule ${rule.id}: missing version`);
    if (!licenseIds.has(rule.licenseId)) errors.push(`rule ${rule.id}: missing license`);
    if (rule.status === 'conditional' && rule.conditions.length === 0) {
      errors.push(`rule ${rule.id}: conditional without conditions`);
    }
    if (rule.status === 'allowed' && rule.evidenceIds.length === 0) {
      errors.push(`rule ${rule.id}: allowed without evidence`);
    }
    if (rule.status === 'restricted' && rule.evidenceIds.length === 0) {
      errors.push(`rule ${rule.id}: restricted without evidence`);
    }
    if (rule.status === 'conflicting' && rule.evidenceIds.length < 2) {
      errors.push(`rule ${rule.id}: conflicting requires at least 2 evidence records`);
    }
    for (const id of rule.evidenceIds) {
      if (!evidenceIds.has(id)) errors.push(`rule ${rule.id}: missing evidence ${id}`);
    }
  }

  for (const license of licenses) {
    if (!license.spdxId && !license.licenseRef) {
      errors.push(`license ${license.id}: requires spdxId or licenseRef`);
    }
    if (license.spdxId && license.officialUrl !== licenseDefinitionUrl(license.spdxId)) {
      errors.push(
        `license ${license.id}: officialUrl must be the SPDX definition (${licenseDefinitionUrl(license.spdxId)})`,
      );
    }
    if (license.spdxId && license.licenseRef) {
      errors.push(`license ${license.id}: spdxId and licenseRef are mutually exclusive`);
    }
  }

  const forbiddenExtensions = ['.ttf', '.otf', '.woff', '.woff2', '.ttc'];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'artifacts') continue;
        await walk(path);
      } else if (forbiddenExtensions.some((ext) => entry.name.toLowerCase().endsWith(ext))) {
        errors.push(`${path}: font binary must not be committed`);
      }
    }
  }
  await walk(getDataDir());

  const ok = errors.length === 0;
  if (ok) {
    console.log(
      `validate: OK — ${families.length} families / ${versions.length} versions / ${rules.length} rules / ${evidence.length} evidence`,
    );
  } else {
    console.error(`validate: ${errors.length} error(s)`);
    for (const error of errors) console.error(`  - ${error}`);
  }
  return { ok, errors };
}

export async function monitor(): Promise<void> {
  const sources = await readJson<Source[]>(join(getDataDir(), 'sources.json'));
  const changes: Array<{
    sourceId: string;
    pinned: string | null;
    latest: string | null;
    needsPin: boolean;
    detectedAt: string;
    url: string;
  }> = [];

  for (const source of sources) {
    if (!source.repositoryUrl || !source.repoPath || !source.repositoryUrl.includes('github.com/')) {
      continue;
    }
    const [, owner, repo] = new URL(source.repositoryUrl).pathname.split('/');
    const url = `https://api.github.com/repos/${owner}/${repo}/commits?path=${encodeURIComponent(source.repoPath)}&per_page=1`;
    try {
      const result = await safeFetchText(url, {
        headers: {
          accept: 'application/vnd.github+json',
          ...(process.env.GITHUB_TOKEN
            ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` }
            : {}),
        },
      });
      const parsed = JSON.parse(result.text) as Array<{ sha: string }>;
      const latest = parsed[0]?.sha ?? null;
      if (!source.pinnedCommit) {
        changes.push({ sourceId: source.id, pinned: null, latest, needsPin: true, detectedAt: now(), url });
      } else if (latest && latest !== source.pinnedCommit) {
        changes.push({ sourceId: source.id, pinned: source.pinnedCommit, latest, needsPin: false, detectedAt: now(), url });
      }
    } catch (error) {
      console.warn(`monitor ${source.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  await writeJson(join(getDataDir(), 'changes', 'pending.json'), changes);

  // D1 + D3：License 文件 hash 监控 + 链接失效检查（一次 GET 同时得出结论）。
  const evidence = await loadCollection<Evidence>('evidence');
  const licenseWatch: Array<{
    sourceId: string;
    url: string;
    knownHashes: string[];
    currentHash: string | null;
    changed: boolean;
    linkStatus: 'ok' | 'unavailable';
    detail?: string;
    checkedAt: string;
  }> = [];
  for (const source of sources) {
    const known = [
      ...new Set(
        evidence
          .filter((item) => item.sourceId === source.id && item.sourceType === 'license_file')
          .map((item) => item.contentHash),
      ),
    ];
    const row = {
      sourceId: source.id,
      url: source.licenseUrl,
      knownHashes: known,
      currentHash: null as string | null,
      changed: false,
      linkStatus: 'unavailable' as 'ok' | 'unavailable',
      detail: undefined as string | undefined,
      checkedAt: now(),
    };
    try {
      const result = await safeFetchText(source.licenseUrl, { maxBytes: 2_000_000 });
      row.linkStatus = 'ok';
      row.currentHash = result.sha256;
      row.changed = known.length > 0 && !known.includes(result.sha256);
    } catch (error) {
      // 有限重试一次，避免瞬时抖动误报失效。
      await new Promise((resolve) => setTimeout(resolve, 1000));
      try {
        const retry = await safeFetchText(source.licenseUrl, { maxBytes: 2_000_000 });
        row.linkStatus = 'ok';
        row.currentHash = retry.sha256;
        row.changed = known.length > 0 && !known.includes(retry.sha256);
      } catch (retryError) {
        row.detail = retryError instanceof Error ? retryError.message : String(retryError);
      }
    }
    if (row.changed || row.linkStatus === 'unavailable') {
      console.warn(
        `monitor ${source.id}: ${row.linkStatus === 'unavailable' ? `link unavailable (${row.detail ?? 'error'})` : 'license hash changed'}`,
      );
    }
    licenseWatch.push(row);
  }
  await writeJson(join(getDataDir(), 'changes', 'license-hashes.json'), licenseWatch);

  // D2：Release/tag 监控。首见 seed lastSeenTag 不报告；tag 前进报告一次并更新记录。
  const releasesPath = join(getDataDir(), 'changes', 'releases.json');
  let previousReleases: Array<{ sourceId: string; repo: string; lastSeenTag: string | null; latestTag: string | null; newRelease: boolean; checkedAt: string }> = [];
  try {
    previousReleases = await readJson(releasesPath);
  } catch {
    // 首次运行没有记录
  }
  const previousTags = new Map(previousReleases.map((row) => [row.sourceId, row.lastSeenTag]));
  const releaseRows: Array<{
    sourceId: string;
    repo: string;
    lastSeenTag: string | null;
    latestTag: string | null;
    newRelease: boolean;
    checkedAt: string;
  }> = [];
  for (const source of sources) {
    if (!source.repositoryUrl?.includes('github.com/')) continue;
    const [, owner, repo] = new URL(source.repositoryUrl).pathname.split('/');
    const repoSlug = `${owner}/${repo}`;
    const url = `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
    let latestTag: string | null = null;
    try {
      const result = await safeFetchText(url, {
        headers: {
          accept: 'application/vnd.github+json',
          ...(process.env.GITHUB_TOKEN
            ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` }
            : {}),
        },
      });
      latestTag = (JSON.parse(result.text) as { tag_name?: string }).tag_name ?? null;
    } catch (error) {
      // 404 = 无 release；其他错误记 warning，latestTag 保持 null 不更新 lastSeen。
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes('404')) {
        console.warn(`monitor release ${source.id}: ${message}`);
      }
    }
    const lastSeenTag = previousTags.get(source.id) ?? null;
    const newRelease = Boolean(lastSeenTag && latestTag && latestTag !== lastSeenTag);
    releaseRows.push({
      sourceId: source.id,
      repo: repoSlug,
      lastSeenTag: latestTag ?? lastSeenTag,
      latestTag,
      newRelease,
      checkedAt: now(),
    });
    if (newRelease) {
      console.warn(`monitor release ${source.id}: ${lastSeenTag} → ${latestTag}`);
    }
  }
  await writeJson(releasesPath, releaseRows);

  const licenseChanged = licenseWatch.filter((row) => row.changed).length;
  const unavailable = licenseWatch.filter((row) => row.linkStatus === 'unavailable').length;
  const newReleases = releaseRows.filter((row) => row.newRelease).length;
  console.log(
    `monitor: ${changes.length} commit change(s), ${licenseChanged} license hash change(s), ${unavailable} unavailable link(s), ${newReleases} new release(s) → datasets/changes/`,
  );
}

export async function metrics(): Promise<{
  d1SourceTraceability: number;
  d2VersionBinding: number;
}> {
  const [evidence, versions, rules] = await Promise.all([
    loadCollection<Evidence>('evidence'),
    loadCollection<Version>('versions'),
    loadCollection<UsageRule>('usage-rules'),
  ]);

  // D1 来源可追溯占比：evidence 的 sourceUrl/finalUrl 指向官方域且为 https。
  const OFFICIAL_HOSTS = new Set([
    'github.com',
    'raw.githubusercontent.com',
    'objects.githubusercontent.com',
    'fonts.google.com',
    'fonts.gstatic.com',
    'spdx.org',
  ]);
  const traceable = evidence.filter((item) => {
    const url = item.sourceUrl || item.finalUrl;
    if (!url || !url.startsWith('https://')) return false;
    try {
      return OFFICIAL_HOSTS.has(new URL(url).hostname);
    } catch {
      return false;
    }
  });
  const d1 = evidence.length === 0 ? 1 : traceable.length / evidence.length;

  // D2 版本/文件级绑定占比：规则绑定到「具名版本号或 commit 锚点」的版本记录。
  const boundVersionIds = new Set(
    versions
      .filter((item) => item.version !== null || Boolean(item.repositoryCommit))
      .map((item) => item.id),
  );
  const boundRules = rules.filter((item) => boundVersionIds.has(item.fontVersionId)).length;
  const d2 = rules.length === 0 ? 1 : boundRules / rules.length;

  const round4 = (value: number): number => Math.round(value * 10000) / 10000;
  const next = { d1SourceTraceability: round4(d1), d2VersionBinding: round4(d2) };
  const manifest = await readJson<Manifest>(join(getDataDir(), 'manifest.json'));
  // 数值不变时不写 manifest：重跑输出保持稳定（可复现门禁）。
  if (stableStringify(manifest.metrics ?? null) !== stableStringify(next)) {
    manifest.metrics = next;
    await writeJson(join(getDataDir(), 'manifest.json'), manifest);
  }
  console.log(
    `metrics: D1 source traceability ${(d1 * 100).toFixed(2)}%, D2 version binding ${(d2 * 100).toFixed(2)}% → manifest.json`,
  );
  return next;
}

export async function release(): Promise<void> {
  const [families, versions, files, licenses, evidence, rules] = await Promise.all([
    loadCollection<Family>('families'),
    loadCollection<Version>('versions'),
    loadCollection<FontFile>('files'),
    loadCollection<License>('licenses'),
    loadCollection<Evidence>('evidence'),
    loadCollection<UsageRule>('usage-rules'),
  ]);
  const manifest = await readJson<Manifest>(join(getDataDir(), 'manifest.json'));
  const bundle = {
    schemaVersion: manifest.schemaVersion,
    pipelineVersion: manifest.pipelineVersion,
    generatedAt: manifest.lastCleanedAt ?? now(),
    families,
    versions,
    files,
    licenses,
    evidence,
    usageRules: rules,
  };
  const text = stableStringify(bundle);
  const { mkdir, writeFile } = await import('node:fs/promises');
  const dist = resolve(process.cwd(), 'dist');
  await mkdir(dist, { recursive: true });
  await writeFile(join(dist, 'dataset.json'), text, 'utf8');
  await writeFile(join(dist, 'SHA256SUMS'), `${sha256(text)}  dataset.json\n`, 'utf8');
  console.log(`release: dist/dataset.json (${sha256(text).slice(0, 16)})`);
}

export interface FontInspection {
  file: string;
  sha256: string;
  size: number;
  familyName: string | null;
  version: number | string | null;
  numGlyphs: number | null;
  characterSet: number | null;
  variationAxes: unknown;
  note: string;
}

export async function inspectFont(filePath: string): Promise<FontInspection> {
  const mod = (await import('fontkit')) as unknown as {
    default?: { openSync: (path: string) => unknown };
    openSync?: (path: string) => unknown;
  };
  const openSync = mod.default?.openSync ?? mod.openSync;
  if (!openSync) throw new Error('fontkit.openSync unavailable');
  const bytes = await readFile(filePath);
  const font = openSync(filePath) as Record<string, unknown>;
  const nameTable = font.name as { getDebugName?: (id: number) => string } | undefined;
  const output: FontInspection = {
    file: filePath,
    sha256: sha256(bytes),
    size: bytes.byteLength,
    familyName: (font.familyName as string | undefined) ?? nameTable?.getDebugName?.(1) ?? null,
    version: (font.fontRevision as number | undefined) ?? nameTable?.getDebugName?.(5) ?? null,
    numGlyphs: (font.numGlyphs as number | undefined) ?? null,
    characterSet: Array.isArray(font.characterSet) ? font.characterSet.length : null,
    variationAxes: font.variationAxes ?? null,
    note: 'cmap presence does not prove correct shaping or regional glyph design.',
  };
  return output;
}
