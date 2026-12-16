import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  ALL_SCHEMAS,
  CHANGE_SCHEMAS,
  HistoryMonitorSnapshotRecord,
  IMPORT_SCHEMAS,
} from './schema.js';
import {
  LICENSE_DIFFS_DIR,
  LICENSE_DIFF_QUEUE_FILE,
  LICENSE_DIFF_RECORDS_DIR,
  LicenseDiffReportSchema,
  LicenseDiffReviewQueueSchema,
  type LicenseDiffReviewQueueItem,
} from './license-diff-schema.js';
import { applyLicenseDiffSummaries, readReviewQueue } from './license-diff.js';
import {
  LICENSE_SNAPSHOT_INDEX_FILE,
  LICENSE_SNAPSHOT_PARAGRAPHS_FILE,
  LICENSE_SNAPSHOTS_DIR,
  LicenseSnapshotIndexSchema,
  LicenseSnapshotParagraphsSchema,
} from './license-snapshot-schema.js';
import { loadLicenseSnapshots, validateLicenseSnapshot } from './license-snapshots.js';
import type {
  Alias,
  Candidate,
  Conflict,
  Correction,
  Evidence,
  Family,
  FontFile,
  License,
  Manifest,
  ReviewEvent,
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
  readJsonSafe,
  licenseDefinitionUrl,
} from './util.js';
import { candidateFamilyId, candidateVersionId } from './identity.js';
import {
  emptyTechnicalProfile,
  extractTechnicalProfile,
  type FontTechnicalProfile,
} from './font-technical.js';
import {
  REVIEW_HISTORY_DIR,
  buildReviewEvents,
  listReviewEvents,
  reconcileReviewHistory,
  validateReviewEvent,
  type ReviewHistoryInput,
} from './review-history.js';
import {
  HISTORY_RELEASES_DIR,
  buildHistoryArtifact,
  buildReleaseBundle,
  buildReleaseSnapshot,
  datasetBundleSha256,
  loadReleaseSnapshots,
  validateReleaseSnapshotFile,
  writeReleaseSnapshot,
} from './history-release.js';

const COLLECTIONS = [
  'candidates',
  'evidence',
  'families',
  'versions',
  'files',
  'licenses',
  'usage-rules',
  'corrections',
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

// catalog 层记录数量大，按集合合并为单个数组文件；deep 层仍逐文件。
const BUNDLED_COLLECTIONS = new Set<string>(['families', 'versions', 'usage-rules']);

async function loadBundle<T>(name: string): Promise<T[]> {
  if (!BUNDLED_COLLECTIONS.has(name)) return [];
  try {
    const parsed = await readJson<T[]>(join(getDataDir(), 'catalog', `${name}.json`));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function loadCollection<T>(name: (typeof COLLECTIONS)[number]): Promise<T[]> {
  const files = await listJson(join(getDataDir(), name));
  const out: T[] = [];
  for (const file of files) out.push(await readJson<T>(file));
  out.push(...(await loadBundle<T>(name)));
  return out;
}

async function loadReviewHistoryInput(partial: Partial<ReviewHistoryInput> = {}): Promise<ReviewHistoryInput> {
  const [families, versions, evidence, corrections, pending, conflicts, driftEvents, releases, candidates] =
    await Promise.all([
      partial.families ? Promise.resolve(partial.families) : loadCollection<Family>('families'),
      partial.versions ? Promise.resolve(partial.versions) : loadCollection<Version>('versions'),
      partial.evidence ? Promise.resolve(partial.evidence) : loadCollection<Evidence>('evidence'),
      partial.corrections ? Promise.resolve(partial.corrections) : loadCollection<Correction>('corrections'),
      partial.pending
        ? Promise.resolve(partial.pending)
        : readJsonSafe<ReviewHistoryInput['pending']>(join(getDataDir(), 'changes', 'pending.json')),
      partial.conflicts
        ? Promise.resolve(partial.conflicts)
        : readJsonSafe<ReviewHistoryInput['conflicts']>(join(getDataDir(), 'changes', 'conflicts.json')),
      partial.driftEvents
        ? Promise.resolve(partial.driftEvents)
        : readJsonSafe<ReviewHistoryInput['driftEvents']>(join(getDataDir(), 'changes', 'drift-events.json')),
      partial.releases
        ? Promise.resolve(partial.releases)
        : readJsonSafe<ReviewHistoryInput['releases']>(join(getDataDir(), 'changes', 'releases.json')),
      partial.candidates
        ? Promise.resolve(partial.candidates)
        : readJsonSafe<Candidate[]>(join(getDataDir(), 'imports', 'candidates.json')),
    ]);
  return {
    families,
    versions,
    evidence,
    corrections,
    pending: Array.isArray(pending) ? pending : [],
    conflicts: Array.isArray(conflicts) ? conflicts : [],
    driftEvents: Array.isArray(driftEvents) ? driftEvents : [],
    releases: Array.isArray(releases) ? releases : [],
    candidates: Array.isArray(candidates) ? candidates : [],
  };
}

async function syncReviewHistory(partial: Partial<ReviewHistoryInput> = {}): Promise<ReviewEvent[]> {
  const input = await loadReviewHistoryInput(partial);
  const events = buildReviewEvents(input);
  await reconcileReviewHistory(events);
  return events;
}

function normalizeKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** 从 OFL 授权 URL 中取目录名（google/fonts 的 ofl/<dir>/OFL.txt）。 */
function oflDir(licenseUrl: string): string | undefined {
  return licenseUrl.match(/\/ofl\/([^/]+)\/OFL\.txt(?:[?#].*)?$/i)?.[1];
}

function candidateMetadataKey(candidate: Candidate): string {
  return normalizeKey(oflDir(candidate.licenseUrl) ?? candidate.name);
}

export interface GfFamilyMeta {
  name: string;
  officialUrl: string;
  popularity?: number;
  tags: string[];
}

export interface GfMetadataIndex {
  source: string;
  fetchedAt: string;
  families: Record<string, GfFamilyMeta>;
  unmatched: string[];
}

const GF_METADATA_URL = 'https://fonts.google.com/metadata/fonts';
const GF_METADATA_PATH = () => join(getDataDir(), 'imports', 'gf-metadata.json');

async function loadGfMetadata(): Promise<GfMetadataIndex | null> {
  try {
    const parsed = await readJson<GfMetadataIndex>(GF_METADATA_PATH());
    return parsed && typeof parsed.families === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

// Google 元数据接口可能带 XSSI 前缀；成功响应为 familyMetadataList。
function parseGfMetadata(text: string): Array<Record<string, unknown>> {
  const parsed = JSON.parse(text.replace(/^\)\]\}'\s*/, '')) as {
    familyMetadataList?: Array<Record<string, unknown>>;
  };
  if (!Array.isArray(parsed.familyMetadataList)) {
    throw new Error('unexpected Google Fonts metadata payload (familyMetadataList missing)');
  }
  return parsed.familyMetadataList;
}

function gfTags(entry: Record<string, unknown>): string[] {
  const tags = new Set<string>();
  const category = typeof entry.category === 'string' ? entry.category : '';
  const categoryTag = category.toLowerCase().replace(/\s+/g, '-');
  if (categoryTag && categoryTag !== 'menu') tags.add(categoryTag);
  const subsets = Array.isArray(entry.subsets)
    ? entry.subsets.filter((item): item is string => typeof item === 'string')
    : [];
  if (subsets.includes('latin')) tags.add('latin');
  if (
    subsets.some((item) =>
      ['chinese-simplified', 'chinese-traditional', 'japanese', 'korean'].includes(item),
    )
  ) {
    tags.add('cjk');
  }
  return [...tags].sort();
}

function gfOfficialUrl(name: string, isNoto: boolean): string {
  const specimen = isNoto ? 'noto/specimen' : 'specimen';
  return `https://fonts.google.com/${specimen}/${encodeURIComponent(name).replace(/%20/g, '+')}`;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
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
      officialUrl: source.officialUrl,
      version: source.version ?? null,
      repositoryCommit: source.pinnedCommit ?? null,
      ...(source.commitDate ? { commitDate: source.commitDate } : {}),
      expectedLicense: source.expectedLicense,
      tags: source.tags ?? [],
      status: previousStatus.get(id) ?? 'confirmed',
      discoveredAt: previousDiscoveredAt.get(id) ?? now(),
      ...(carriedEvidence?.size ? { evidenceIds: [...carriedEvidence].sort() } : {}),
      ...(source.licenseHistory?.length ? { licenseHistory: source.licenseHistory } : {}),
      ...(source.conflict
        ? {
            conflict: {
              ...source.conflict,
              materiality: source.conflict.materiality ?? 'substantive',
            },
          }
        : {}),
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

/**
 * 拉取 Google Fonts 目录元数据，按标准化 slug 建立候选 → 显示名/官方页/排序位索引。
 * 只写匹配到的候选；未匹配项记入 unmatched，不改变候选状态。
 */
export async function enrich(): Promise<void> {
  const candidates = await readJson<Candidate[]>(join(getDataDir(), 'imports', 'candidates.json'));
  const metadataPath = GF_METADATA_PATH();

  let entries: Array<Record<string, unknown>>;
  try {
    const result = await safeFetchText(GF_METADATA_URL, {
      headers: { 'user-agent': 'fontledger/0.1 (+https://github.com/yyxiong/fontledger)' },
      maxBytes: 20_000_000,
      timeoutMs: 60_000,
    });
    entries = parseGfMetadata(result.text);
  } catch (error) {
    const cached = await loadGfMetadata();
    if (!cached) throw error;
    console.warn(
      `enrich: metadata fetch failed (${error instanceof Error ? error.message : String(error)}); reusing cached index from ${cached.fetchedAt}`,
    );
    console.log(
      `enrich: ${Object.keys(cached.families).length} cached families, ${cached.unmatched.length} unmatched`,
    );
    return;
  }

  const byKey = new Map<string, GfFamilyMeta>();
  const collisions = new Set<string>();
  for (const entry of entries) {
    const name = typeof entry.family === 'string' ? entry.family : '';
    const key = normalizeKey(name);
    if (!key) continue;
    if (byKey.has(key)) {
      collisions.add(key);
      continue;
    }
    const popularity =
      typeof entry.defaultSort === 'number' && Number.isInteger(entry.defaultSort) && entry.defaultSort > 0
        ? entry.defaultSort
        : undefined;
    byKey.set(key, {
      name,
      officialUrl: gfOfficialUrl(name, entry.isNoto === true),
      ...(popularity ? { popularity } : {}),
      tags: gfTags(entry),
    });
  }

  const families: Record<string, GfFamilyMeta> = {};
  const unmatched = new Set<string>();
  for (const candidate of candidates) {
    const key = candidateMetadataKey(candidate);
    const meta = key ? byKey.get(key) : undefined;
    if (meta) {
      families[key] = meta;
    } else {
      unmatched.add(oflDir(candidate.licenseUrl) ?? candidate.name);
    }
  }

  const sortedFamilies = Object.fromEntries(
    Object.entries(families).sort(([a], [b]) => a.localeCompare(b)),
  );
  const index: GfMetadataIndex = {
    source: GF_METADATA_URL,
    fetchedAt: now(),
    families: sortedFamilies,
    unmatched: [...unmatched].sort(),
  };
  await writeJson(metadataPath, index);

  if (collisions.size > 0) {
    console.warn(`enrich: ${collisions.size} normalized name collision(s): ${[...collisions].sort().join(', ')}`);
  }
  console.log(
    `enrich: ${Object.keys(sortedFamilies).length} matched families, ${index.unmatched.length} unmatched → datasets/imports/gf-metadata.json`,
  );
}

/**
 * 将能在当前 Google Fonts 元数据中匹配到的 OFL 排队候选提升为 catalog 层。
 * 默认 --all；--batch N 仅提升按 popularity/名称排序后的前 N 个。
 */
export async function promote(args: string[] = []): Promise<void> {
  let batch: number | null = null;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--all') {
      batch = null;
    } else if (arg === '--batch') {
      const value = Number(args[++index]);
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error('promote: --batch requires a positive integer');
      }
      batch = value;
    } else {
      throw new Error(`promote: unknown option ${arg} (use --all or --batch N)`);
    }
  }

  const metadata = await loadGfMetadata();
  if (!metadata) {
    throw new Error('promote: datasets/imports/gf-metadata.json missing; run npm run enrich first');
  }
  const candidatesPath = join(getDataDir(), 'imports', 'candidates.json');
  const candidates = await readJson<Candidate[]>(candidatesPath);

  // 已 curated（deep）的家族不再以 catalog 重复导入：保留人工名称/URL/审核语义。
  const deepKeys = new Set<string>();
  const deepNames = new Set<string>();
  for (const candidate of candidates) {
    if ((candidate.status ?? 'confirmed') !== 'confirmed' || candidate.tier === 'catalog') continue;
    deepKeys.add(candidateMetadataKey(candidate));
    deepNames.add(normalizeKey(candidate.name));
  }

  const skipped = { notQueued: 0, notOfl: 0, noOflDirectory: 0, unmatched: 0, alreadyDeep: 0 };
  const eligible: Candidate[] = [];
  const unmatchedKeys = new Set<string>();
  for (const candidate of candidates) {
    if ((candidate.status ?? 'confirmed') !== 'queued') {
      skipped.notQueued++;
      continue;
    }
    if (candidate.expectedLicense !== 'OFL-1.1') {
      skipped.notOfl++;
      continue;
    }
    const dir = oflDir(candidate.licenseUrl);
    if (!dir) {
      skipped.noOflDirectory++;
      continue;
    }
    const key = normalizeKey(dir);
    const meta = metadata.families[key];
    if (!meta) {
      skipped.unmatched++;
      unmatchedKeys.add(dir);
      continue;
    }
    if (deepKeys.has(key) || deepNames.has(normalizeKey(meta.name))) {
      skipped.alreadyDeep++;
      continue;
    }
    eligible.push(candidate);
  }

  const popularity = (candidate: Candidate): number =>
    metadata.families[normalizeKey(oflDir(candidate.licenseUrl)!)]?.popularity ??
    Number.MAX_SAFE_INTEGER;
  eligible.sort(
    (a, b) => popularity(a) - popularity(b) || a.name.localeCompare(b.name),
  );

  const selected = batch === null ? eligible : eligible.slice(0, batch);
  for (const candidate of selected) {
    candidate.status = 'confirmed';
    candidate.tier = 'catalog';
  }

  if (selected.length > 0) {
    await writeJson(candidatesPath, candidates);
  }

  const report = {
    generatedAt: now(),
    batch: batch ?? 'all',
    promoted: selected.length,
    promotedIds: selected.map((item) => item.id),
    eligible: eligible.length,
    remainingQueued: candidates.filter((item) => (item.status ?? 'confirmed') === 'queued').length,
    skipped,
    unmatched: [...unmatchedKeys].sort(),
  };
  await writeJson(join(getDataDir(), 'imports', 'promotion-report.json'), report);

  console.log(
    `promote: ${selected.length} candidate(s) → confirmed/catalog (${eligible.length} eligible, ${report.remainingQueued} still queued)`,
  );
  if (Object.values(skipped).some((count) => count > 0)) {
    console.log(
      `promote: skipped ${skipped.notQueued} non-queued, ${skipped.notOfl} non-OFL, ${skipped.noOflDirectory} without OFL dir, ${skipped.unmatched} unmatched, ${skipped.alreadyDeep} already deep`,
    );
  }
}

type FetchOutcome =
  | { ok: true; result: Awaited<ReturnType<typeof safeFetchText>> }
  | { ok: false; error: string };

async function fetchWithRetry(url: string): Promise<FetchOutcome> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return { ok: true, result: await safeFetchText(url) };
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      // 4xx（429 除外）是确定性失败，重试不会改变结果。
      if (/HTTP 4\d\d/.test(message) && !/HTTP 429/.test(message)) break;
      if (attempt < 3) await sleep(500 * 2 ** (attempt - 1));
    }
  }
  return { ok: false, error: lastError instanceof Error ? lastError.message : String(lastError) };
}

export async function fetch(options: { force?: boolean; concurrency?: number } = {}): Promise<void> {
  const concurrency = options.concurrency ?? 8;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new Error('fetch: concurrency must be an integer between 1 and 32');
  }
  const candidatesPath = join(getDataDir(), 'imports', 'candidates.json');
  const candidates = await readJson<Candidate[]>(candidatesPath);
  // queued（自动发现待审）/ dismissed（人工否决）不进入抓取；回写时保留原状态。
  const active = candidates.filter((item) => (item.status ?? 'confirmed') === 'confirmed');
  const errors: Array<{
    sourceId: string;
    candidateId: string;
    candidateName: string;
    url: string;
    error: string;
  }> = [];

  // 预读被引用的 evidence：用于幂等跳过，避免每次全量重抓。
  const referencedIds = [...new Set(active.flatMap((item) => item.evidenceIds ?? []))];
  const evidenceCache = new Map<string, Evidence>();
  await mapLimit(referencedIds, 16, async (id) => {
    try {
      evidenceCache.set(id, await readJson<Evidence>(join(getDataDir(), 'evidence', `${id}.json`)));
    } catch {
      // 关联指向的文件不存在（旧数据/手工编辑），按缺失处理。
    }
  });

  const pending = active.map((candidate) => {
    // 当前 revision + 声明的历史 revision 都抓取；同一来源的多份 hash 会在 normalize 里生成 conflicting。
    const urls = [...new Set([candidate.licenseUrl, ...(candidate.licenseHistory ?? [])])];
    const todo = urls.filter((url) => {
      if (options.force) return true;
      return !(candidate.evidenceIds ?? []).some(
        (id) => evidenceCache.get(id)?.sourceUrl === url,
      );
    });
    return { candidate, urls, todo };
  });

  // 先按 URL 去重并发抓取，再按候选顺序落证据：共享 hash 的归属不随完成顺序漂移。
  const uniqueUrls = [...new Set(pending.flatMap((item) => item.todo))].sort();
  const fetched = new Map<string, FetchOutcome>();
  let completed = 0;
  await mapLimit(uniqueUrls, concurrency, async (url) => {
    fetched.set(url, await fetchWithRetry(url));
    completed++;
    if (completed % 200 === 0) console.log(`fetch: ${completed}/${uniqueUrls.length} URLs`);
  });

  const created = new Map<string, Evidence>();
  const demoted: Array<{ candidateId: string; name: string }> = [];
  for (const { candidate, urls } of pending) {
    const evidenceIds = [...(candidate.evidenceIds ?? [])];
    for (const url of urls) {
      const outcome = fetched.get(url);
      if (!outcome) continue; // 幂等跳过：已有同 URL 证据
      const isHistory = url !== candidate.licenseUrl;
      if (!outcome.ok) {
        errors.push({
          sourceId: candidate.sourceId,
          candidateId: candidate.id,
          candidateName: candidate.name,
          url,
          error: outcome.error,
        });
        continue;
      }
      const result = outcome.result;
      const id = `ev_${result.sha256.slice(0, 24)}`;
      let evidence = created.get(id) ?? evidenceCache.get(id);
      if (!evidence) {
        // 内容 hash 已存在但未被候选显式引用时，沿用 append-only 记录（含旧 provenance/时间）。
        try {
          evidence = await readJson<Evidence>(join(getDataDir(), 'evidence', `${id}.json`));
          evidenceCache.set(id, evidence);
        } catch {
          // 首次见到该内容
        }
      }
      if (!evidence) {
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
        created.set(id, evidence);
        evidenceCache.set(id, evidence);
      }
      if (!evidenceIds.includes(id)) evidenceIds.push(id);
    }
    if (evidenceIds.length) {
      candidate.evidenceIds = evidenceIds;
    } else if (candidate.tier === 'catalog') {
      // catalog 依赖证据生成 OFL 模板；抓取全失败时退回 queued，避免生成无证据的 unknown 规则。
      candidate.status = 'queued';
      demoted.push({ candidateId: candidate.id, name: candidate.name });
    }
  }

  for (const item of created.values()) {
    await writeJson(join(getDataDir(), 'evidence', `${item.id}.json`), item);
  }
  await writeJson(candidatesPath, candidates);
  await writeJson(join(getDataDir(), 'imports', 'fetch-errors.json'), errors);
  await writeJson(join(getDataDir(), 'imports', 'fetch-report.json'), {
    generatedAt: now(),
    requestedUrls: uniqueUrls.length,
    fetchedUrls: [...fetched.values()].filter((item) => item.ok).length,
    newEvidence: created.size,
    skippedCandidates: pending.filter((item) => item.todo.length === 0).length,
    demoted,
    errors,
  });
  for (const item of demoted) {
    console.warn(`fetch: catalog candidate ${item.name} demoted to queued (no evidence)`);
  }
  console.log(
    `fetch: ${uniqueUrls.length} URLs (${options.force ? 'forced' : 'idempotent'}), ${created.size} new evidence, ${errors.length} errors, ${demoted.length} demoted`,
  );
}

// 冲突规则的说明：类型、差异点、适用版本/commit，以及每条证据的 URL + hash。
// 不含抓取时间，避免重抓 evidence 时 normalize 输出漂移。
function conflictRuleConditions(
  candidate: Candidate,
  conflict: Conflict,
  sourceEvidence: Evidence[],
): string[] {
  const conditions = [`Conflict type: ${conflict.type}.`, `Note: ${conflict.note}`];
  if (candidate.version) conditions.push(`Applicable font version: ${candidate.version}.`);
  if (candidate.repositoryCommit) {
    conditions.push(`Pinned repository commit: ${candidate.repositoryCommit}.`);
  }
  const ordered = [...sourceEvidence].sort(
    (a, b) => a.sourceUrl.localeCompare(b.sourceUrl) || a.contentHash.localeCompare(b.contentHash),
  );
  for (const item of ordered) {
    const revision = item.sourceRevision ? `, revision ${item.sourceRevision}` : '';
    conditions.push(
      `Evidence: ${item.sourceUrl} (sha256 ${item.contentHash.slice(0, 12)}${revision}).`,
    );
  }
  return conditions;
}

function normalizeAliasKey(value: string): string {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

async function loadCuratedAliases(): Promise<Alias[]> {
  const path = join(getDataDir(), 'aliases.json');
  let raw: unknown;
  try {
    raw = await readJson(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (!Array.isArray(raw)) throw new Error('aliases.json: expected a JSON array');
  return raw.map((item, index) => {
    const parsed = ALL_SCHEMAS.aliases.safeParse(item);
    if (!parsed.success) {
      throw new Error(
        `aliases.json[${index}]: schema error: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
      );
    }
    return parsed.data;
  });
}

export async function normalize(): Promise<void> {
  const candidates = (await readJson<Candidate[]>(join(getDataDir(), 'imports', 'candidates.json')))
    // 只对进入流水线（confirmed，旧数据无 status 视为 confirmed）的候选建记录。
    .filter((item) => (item.status ?? 'confirmed') === 'confirmed');
  const evidence = await loadCollection<Evidence>('evidence');
  const metadata = await loadGfMetadata();
  const curatedAliases = await loadCuratedAliases();
  const curatedAliasesByFamily = new Map<string, string[]>();
  for (const entry of curatedAliases) {
    const key = normalizeAliasKey(entry.family);
    const list = curatedAliasesByFamily.get(key) ?? [];
    list.push(entry.alias);
    curatedAliasesByFamily.set(key, list);
  }

  // 重建前读取现有记录：内容未变的记录保留时间戳，保证同输入同输出。
  const previousFamilies = new Map((await loadCollection<Family>('families')).map((r) => [r.id, r]));
  const previousVersions = new Map((await loadCollection<Version>('versions')).map((r) => [r.id, r]));
  const previousLicenses = new Map((await loadCollection<License>('licenses')).map((r) => [r.id, r]));
  const fontFiles = await loadCollection<FontFile>('files');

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
  const conflicts: Array<{
    sourceId: string;
    familyId: string;
    familyName: string;
    versionId: string;
    type: Conflict['type'];
    note: string;
    evidenceIds: string[];
    hashes: string[];
  }> = [];
  const catalogFamilyIds = new Set<string>();
  const catalogVersionIds = new Set<string>();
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
    const tier = candidate.tier ?? 'deep';
    const meta = metadata?.families[candidateMetadataKey(candidate)];
    const familyName = tier === 'catalog' ? meta?.name ?? candidate.name : candidate.name;
    // id 始终由目录/curated slug 生成，保证 catalog 显示名变化不会改 URL。
    const familyId = candidateFamilyId(candidate);
    // commit 是上游锚点，不是字体版本；同一 commit 下同一版本只生成一条 Version。
    const versionId = candidateVersionId(candidate);
    if (tier === 'catalog') {
      catalogFamilyIds.add(familyId);
      catalogVersionIds.add(versionId);
    }
    const licenseName = candidate.expectedLicense ?? 'unknown';
    const spdxId = /^[A-Za-z0-9.-]+$/.test(licenseName) && licenseName !== 'unknown'
      ? licenseName
      : null;
    const licenseId = stableId('lic', [spdxId ?? licenseName]);
    // 优先使用 fetch 回填的候选级关联；旧数据回退到按 sourceId 匹配。
    const sourceEvidence = candidate.evidenceIds?.length
      ? evidence.filter((item) => candidate.evidenceIds!.includes(item.id))
      : bySource.get(candidate.sourceId) ?? [];
    const hashes = [...new Set(sourceEvidence.map((item) => item.contentHash))].sort();
    // 只有明确 curated 的非实质性 license_revision（如仅版权署名/FAQ URL 变化）
    // 才只保留多份证据而不升级为 conflicting；其余多 hash 情况一律保留冲突。
    const nonSubstantiveRevision =
      hashes.length > 1 &&
      candidate.conflict?.type === 'license_revision' &&
      candidate.conflict.materiality === 'non_substantive';
    const isConflict = hashes.length > 1 && !nonSubstantiveRevision;
    const conflictMeta = isConflict
      ? candidate.conflict
        ? {
            ...candidate.conflict,
            materiality: candidate.conflict.materiality ?? 'substantive',
          }
        : undefined
      : undefined;
    if (isConflict) {
      conflicts.push({
        sourceId: candidate.sourceId,
        familyId,
        familyName,
        versionId,
        // validate 强制冲突版本必须带 curated 元数据；缺失时先留空以便门禁报错。
        type: conflictMeta?.type ?? 'source_mismatch',
        note: conflictMeta?.note ?? 'Conflict metadata missing; curation required.',
        evidenceIds: sourceEvidence.map((item) => item.id).sort(),
        hashes,
      });
    }

    // 多版本家族会多次进入循环：家族级字段取首个非空值，tags 跨版本取并集，
    // 避免结果依赖 sources.json 中历史版本的排列顺序。
    const existingFamily = families.get(familyId);
    families.set(familyId, withStableTimestamp(
      {
        id: familyId,
        name: familyName,
        normalizedName: familyName.toLowerCase(),
        foundry: existingFamily?.foundry ?? candidate.foundry,
        officialUrl: existingFamily?.officialUrl ?? candidate.officialUrl ?? meta?.officialUrl,
        repositoryUrl: existingFamily?.repositoryUrl ?? candidate.repositoryUrl,
        aliases: [
          ...new Set([
            ...(existingFamily?.aliases ?? []),
            ...(curatedAliasesByFamily.get(normalizeAliasKey(familyName)) ?? []),
            ...(tier === 'catalog' && meta && candidate.name !== meta.name ? [candidate.name] : []),
          ]),
        ].sort(),
        tags: [
          ...new Set([
            ...(existingFamily?.tags ?? []),
            ...(candidate.tags ?? []),
            ...(meta?.tags ?? []),
          ]),
        ].sort(),
        tier,
        ...(meta?.popularity ? { popularity: meta.popularity } : {}),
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
        ...(candidate.commitDate ? { commitDate: candidate.commitDate } : {}),
        sourceType: 'official_repository',
        verificationStatus: isConflict ? 'conflicting' : 'needs_review',
        ...(conflictMeta ? { conflict: conflictMeta } : {}),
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
    const conflictConditions = conflictMeta
      ? conflictRuleConditions(candidate, conflictMeta, sourceEvidence)
      : [];
    for (const dimension of DIMENSIONS) {
      const template = useTemplate
        ? OFL_TEMPLATE[dimension]
        : isConflict
          // 冲突是一等状态：不允许推断为允许/禁止，等人工复核（validate 要求 ≥2 证据且 hash 不同）。
          ? { status: 'conflicting' as const, conditions: conflictConditions }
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

  const byId = <T extends { id: string }>(items: T[]): T[] =>
    items.sort((a, b) => a.id.localeCompare(b.id));
  const deepFamilies = byId([...families.values()].filter((item) => !catalogFamilyIds.has(item.id)));
  const deepVersions = byId([...versions.values()].filter((item) => !catalogVersionIds.has(item.id)));
  const deepRules = byId(rules.filter((item) => !catalogVersionIds.has(item.fontVersionId)));
  const catalogFamilies = byId([...families.values()].filter((item) => catalogFamilyIds.has(item.id)));
  const catalogVersions = byId([...versions.values()].filter((item) => catalogVersionIds.has(item.id)));
  const catalogRules = byId(rules.filter((item) => catalogVersionIds.has(item.fontVersionId)));

  for (const item of deepFamilies) await writeJson(join(getDataDir(), 'families', `${item.id}.json`), item);
  for (const item of deepVersions) await writeJson(join(getDataDir(), 'versions', `${item.id}.json`), item);
  for (const [id, item] of licenses) await writeJson(join(getDataDir(), 'licenses', `${id}.json`), item);
  for (const item of deepRules) await writeJson(join(getDataDir(), 'usage-rules', `${item.id}.json`), item);

  const catalogDir = join(getDataDir(), 'catalog');
  await rm(catalogDir, { recursive: true, force: true });
  if (catalogFamilies.length || catalogVersions.length || catalogRules.length) {
    await mkdirCompat(catalogDir);
    await writeJson(join(catalogDir, 'families.json'), catalogFamilies);
    await writeJson(join(catalogDir, 'versions.json'), catalogVersions);
    await writeJson(join(catalogDir, 'usage-rules.json'), catalogRules);
  }
  conflicts.sort(
    (a, b) => a.versionId.localeCompare(b.versionId) || a.sourceId.localeCompare(b.sourceId),
  );
  // 变更队列中的条款 diff 事实回填到冲突记录；没有队列文件时保持原样。
  const reviewQueue = await readReviewQueue(getDataDir());
  const conflictsWithDiff = applyLicenseDiffSummaries(conflicts, reviewQueue);
  await writeJson(join(getDataDir(), 'changes', 'conflicts.json'), conflictsWithDiff);
  await syncReviewHistory({
    families: [...families.values()],
    versions: [...versions.values()],
    candidates,
    evidence,
    conflicts: conflictsWithDiff as ReviewHistoryInput['conflicts'],
  });

  const manifest = await readJson<Manifest>(join(getDataDir(), 'manifest.json'));
  const datasetHash = sha256(
    stableStringify([
      [...families.values()].sort((a, b) => a.id.localeCompare(b.id)),
      [...versions.values()].sort((a, b) => a.id.localeCompare(b.id)),
      [...fontFiles].sort((a, b) => a.id.localeCompare(b.id)),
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
    files: fontFiles.length,
    licenses: licenses.size,
    evidence: evidence.length,
    usageRules: rules.length,
  };
  await writeJson(join(getDataDir(), 'manifest.json'), manifest);

  console.log(
    `normalize: ${families.size} families, ${versions.size} versions, ${fontFiles.length} files, ${licenses.size} licenses, ${rules.length} rules, ${conflicts.length} conflicts`,
  );
}

export async function validate(): Promise<{ ok: boolean; errors: string[] }> {
  const errors: string[] = [];
  const collections: Record<string, unknown[]> = {};

  for (const name of COLLECTIONS) {
    const files = await listJson(join(getDataDir(), name));
    const seen = new Set<string>();
    collections[name] = [];
    const checkRecord = (source: string, parsed: unknown, raw?: string): void => {
      const schema = ALL_SCHEMAS[name];
      const result = schema.safeParse(parsed);
      if (!result.success) {
        errors.push(`${source}: schema error: ${result.error.issues.map((i) => i.message).join('; ')}`);
        return;
      }
      const id = (parsed as { id?: string }).id;
      if (id) {
        if (seen.has(id)) errors.push(`${name}: duplicate id ${id}`);
        seen.add(id);
      }
      if (raw !== undefined && stableStringify(parsed) !== raw) {
        errors.push(`${source}: not deterministic (run normalize to rewrite)`);
      }
      collections[name].push(parsed);
    };
    for (const file of files) {
      const raw = await readFile(file, 'utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        errors.push(`${file}: invalid JSON (${String(error)})`);
        continue;
      }
      checkRecord(file, parsed, raw);
    }
    if (BUNDLED_COLLECTIONS.has(name)) {
      const bundlePath = join(getDataDir(), 'catalog', `${name}.json`);
      let raw: string | null = null;
      try {
        raw = await readFile(bundlePath, 'utf8');
      } catch {
        // 无 catalog bundle 时跳过（全 deep 数据集或首次迁移）
      }
      if (raw !== null) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch (error) {
          errors.push(`${bundlePath}: invalid JSON (${String(error)})`);
          continue;
        }
        if (!Array.isArray(parsed)) {
          errors.push(`${bundlePath}: expected a JSON array`);
        } else {
          if (stableStringify(parsed) !== raw) {
            errors.push(`${bundlePath}: not deterministic (run normalize to rewrite)`);
          }
          for (const record of parsed) checkRecord(bundlePath, record);
        }
      }
    }
  }

  const families = collections.families as Family[];
  const versions = collections.versions as Version[];
  const fontFiles = collections.files as FontFile[];
  const licenses = collections.licenses as License[];
  const evidence = collections.evidence as Evidence[];
  const rules = collections['usage-rules'] as UsageRule[];
  const corrections = collections.corrections as Correction[];
  const familyIds = new Set(families.map((item) => item.id));
  const versionIds = new Set(versions.map((item) => item.id));
  const licenseIds = new Set(licenses.map((item) => item.id));
  const evidenceIds = new Set(evidence.map((item) => item.id));
  const evidenceHashes = new Map(evidence.map((item) => [item.id, item.contentHash]));
  const filesById = new Map(fontFiles.map((item) => [item.id, item]));

  const parseWithSchema = (
    schema: {
      safeParse(value: unknown): {
        success: boolean;
        data?: unknown;
        error?: { issues: Array<{ message: string }> };
      };
    },
    value: unknown,
  ) => schema.safeParse(value);

  const sourceIds = new Set<string>();
  {
    const path = join(getDataDir(), 'sources.json');
    let raw: string | null = null;
    try {
      raw = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        errors.push('sources.json: missing');
      } else {
        errors.push(`sources.json: ${String(error)}`);
      }
    }
    if (raw !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        errors.push(`sources.json: invalid JSON (${String(error)})`);
        parsed = undefined;
      }
      if (parsed !== undefined) {
        if (!Array.isArray(parsed)) {
          errors.push('sources.json: expected a JSON array');
        } else {
          for (const record of parsed) {
            const result = parseWithSchema(ALL_SCHEMAS.sources, record);
            if (!result.success) {
              errors.push(
                `sources.json: schema error: ${result.error?.issues.map((i) => i.message).join('; ') ?? 'invalid'}`,
              );
              continue;
            }
            const source = result.data as {
              id: string;
              licenseHistory?: string[];
              conflict?: { type: string; materiality: string };
            };
            if (sourceIds.has(source.id)) errors.push(`sources: duplicate id ${source.id}`);
            sourceIds.add(source.id);
            if (
              source.conflict?.materiality === 'non_substantive' &&
              !(source.licenseHistory?.length)
            ) {
              errors.push(
                `sources: ${source.id}: non_substantive license_revision requires licenseHistory`,
              );
            }
          }
        }
      }
    }
  }

  {
    const path = join(getDataDir(), 'imports', 'candidates.json');
    let raw: string | null = null;
    try {
      raw = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        errors.push(`imports/candidates.json: ${String(error)}`);
      }
    }
    if (raw !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        errors.push(`imports/candidates.json: invalid JSON (${String(error)})`);
        parsed = undefined;
      }
      if (parsed !== undefined) {
        if (!Array.isArray(parsed)) {
          errors.push('imports/candidates.json: expected a JSON array');
        } else {
          if (stableStringify(parsed) !== raw) {
            errors.push('imports/candidates.json: not deterministic (run normalize to rewrite)');
          }
          const seen = new Set<string>();
          for (const record of parsed) {
            const result = parseWithSchema(ALL_SCHEMAS.candidates, record);
            if (!result.success) {
              errors.push(
                `imports/candidates.json: schema error: ${result.error?.issues.map((i) => i.message).join('; ') ?? 'invalid'}`,
              );
              continue;
            }
            const candidate = result.data as {
              id: string;
              sourceId: string;
              evidenceIds?: string[];
            };
            if (seen.has(candidate.id)) errors.push(`candidates: duplicate id ${candidate.id}`);
            seen.add(candidate.id);
            if (
              candidate.sourceId !== 'tree-scan' &&
              sourceIds.size > 0 &&
              !sourceIds.has(candidate.sourceId)
            ) {
              errors.push(`candidate ${candidate.id}: missing source ${candidate.sourceId}`);
            }
            for (const id of candidate.evidenceIds ?? []) {
              if (!evidenceIds.has(id)) {
                errors.push(`candidate ${candidate.id}: missing evidence ${id}`);
              }
            }
          }
        }
      }
    }
  }

  const importSpecs = [
    ['discover-cache', IMPORT_SCHEMAS['discover-cache']],
    ['fetch-errors', IMPORT_SCHEMAS['fetch-errors']],
    ['fetch-report', IMPORT_SCHEMAS['fetch-report']],
    ['file-import-report', IMPORT_SCHEMAS['file-import-report']],
    ['gf-metadata', IMPORT_SCHEMAS['gf-metadata']],
    ['promotion-report', IMPORT_SCHEMAS['promotion-report']],
  ] as const;
  for (const [name, schema] of importSpecs) {
    const path = join(getDataDir(), 'imports', `${name}.json`);
    let raw: string | null = null;
    try {
      raw = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        errors.push(`imports/${name}.json: ${String(error)}`);
      }
    }
    if (raw === null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      errors.push(`imports/${name}.json: invalid JSON (${String(error)})`);
      continue;
    }
    if (stableStringify(parsed) !== raw) {
      errors.push(`imports/${name}.json: not deterministic (run normalize to rewrite)`);
    }
    const result = parseWithSchema(schema, parsed);
    if (!result.success) {
      errors.push(
        `imports/${name}.json: schema error: ${result.error?.issues.map((i) => i.message).join('; ') ?? 'invalid'}`,
      );
    }
  }

  const changeSpecs = [
    ['pending', CHANGE_SCHEMAS.pending],
    ['license-hashes', CHANGE_SCHEMAS['license-hashes']],
    ['releases', CHANGE_SCHEMAS.releases],
    ['drift-events', CHANGE_SCHEMAS['drift-events']],
    ['conflicts', CHANGE_SCHEMAS.conflicts],
  ] as const;
  type ChangeName = (typeof changeSpecs)[number][0];
  const changeRows: Partial<Record<ChangeName, Array<Record<string, unknown>>>> = {};
  for (const [name, schema] of changeSpecs) {
    const path = join(getDataDir(), 'changes', `${name}.json`);
    let raw: string | null = null;
    try {
      raw = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        errors.push(`changes/${name}.json: ${String(error)}`);
      }
    }
    if (raw === null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      errors.push(`changes/${name}.json: invalid JSON (${String(error)})`);
      continue;
    }
    if (!Array.isArray(parsed)) {
      errors.push(`changes/${name}.json: expected a JSON array`);
      continue;
    }
    if (stableStringify(parsed) !== raw) {
      errors.push(`changes/${name}.json: not deterministic (run normalize to rewrite)`);
    }
    const rows: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    for (const record of parsed) {
      const result = parseWithSchema(schema, record);
      if (!result.success) {
        errors.push(
          `changes/${name}.json: schema error: ${result.error?.issues.map((i) => i.message).join('; ') ?? 'invalid'}`,
        );
        continue;
      }
      const row = result.data as Record<string, unknown>;
      const sourceId = String(row.sourceId);
      if (sourceIds.size > 0 && !sourceIds.has(sourceId)) {
        errors.push(`changes/${name}.json: unknown sourceId ${sourceId}`);
      }
      const key =
        name === 'drift-events'
          ? `${sourceId}:${String(row.kind)}`
          : name === 'conflicts'
            ? `${String(row.versionId)}:${sourceId}`
            : sourceId;
      if (seen.has(key)) errors.push(`changes/${name}.json: duplicate record ${key}`);
      seen.add(key);
      rows.push(row);
    }
    changeRows[name] = rows;
  }

  const diffReports = new Map<
    string,
    { queueItemId: string; beforeHash: string; afterHash: string }
  >();
  const diffQueueItems = new Map<string, { diffId: string }>();
  {
    const recordsDir = join(getDataDir(), LICENSE_DIFFS_DIR, LICENSE_DIFF_RECORDS_DIR);
    const files = await listJson(recordsDir);
    for (const file of files) {
      const raw = await readFile(file, 'utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        errors.push(`${file}: invalid JSON (${String(error)})`);
        continue;
      }
      if (stableStringify(parsed) !== raw) {
        errors.push(`${file}: not deterministic (run license-diff to rewrite)`);
      }
      const result = parseWithSchema(LicenseDiffReportSchema, parsed);
      if (!result.success) {
        errors.push(
          `${file}: schema error: ${result.error?.issues.map((i) => i.message).join('; ') ?? 'invalid'}`,
        );
        continue;
      }
      const report = result.data as {
        id: string;
        before: { contentHash: string };
        after: { contentHash: string };
        review: { queueItemId: string };
      };
      if (file.split('/').pop() !== `${report.id}.json`) {
        errors.push(`${file}: filename does not match license diff id ${report.id}`);
      }
      if (diffReports.has(report.id)) {
        errors.push(`${LICENSE_DIFFS_DIR}/${LICENSE_DIFF_RECORDS_DIR}: duplicate id ${report.id}`);
      }
      diffReports.set(report.id, {
        queueItemId: report.review.queueItemId,
        beforeHash: report.before.contentHash,
        afterHash: report.after.contentHash,
      });
    }
    const queuePath = join(getDataDir(), LICENSE_DIFFS_DIR, LICENSE_DIFF_QUEUE_FILE);
    let rawQueue: string | null = null;
    try {
      rawQueue = await readFile(queuePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        errors.push(`${LICENSE_DIFFS_DIR}/${LICENSE_DIFF_QUEUE_FILE}: ${String(error)}`);
      }
    }
    if (rawQueue !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawQueue);
      } catch (error) {
        errors.push(`${LICENSE_DIFFS_DIR}/${LICENSE_DIFF_QUEUE_FILE}: invalid JSON (${String(error)})`);
      }
      if (parsed !== undefined) {
        if (stableStringify(parsed) !== rawQueue) {
          errors.push(
            `${LICENSE_DIFFS_DIR}/${LICENSE_DIFF_QUEUE_FILE}: not deterministic (run license-diff to rewrite)`,
          );
        }
        const result = parseWithSchema(LicenseDiffReviewQueueSchema, parsed);
        if (!result.success) {
          errors.push(
            `${LICENSE_DIFFS_DIR}/${LICENSE_DIFF_QUEUE_FILE}: schema error: ${result.error?.issues.map((i) => i.message).join('; ') ?? 'invalid'}`,
          );
        } else {
          for (const item of result.data as LicenseDiffReviewQueueItem[]) {
            if (diffQueueItems.has(item.id)) {
              errors.push(
                `${LICENSE_DIFFS_DIR}/${LICENSE_DIFF_QUEUE_FILE}: duplicate item id ${item.id}`,
              );
            }
            diffQueueItems.set(item.id, { diffId: item.diffId });
            const report = diffReports.get(item.diffId);
            if (!report) {
              errors.push(
                `${LICENSE_DIFFS_DIR}/${LICENSE_DIFF_QUEUE_FILE}: unknown diffId ${item.diffId}`,
              );
            } else {
              if (report.queueItemId !== item.id) {
                errors.push(
                  `${LICENSE_DIFFS_DIR}/${LICENSE_DIFF_QUEUE_FILE}: queue item ${item.id} does not match report queueItemId ${report.queueItemId}`,
                );
              }
              if (report.beforeHash !== item.beforeHash || report.afterHash !== item.afterHash) {
                errors.push(
                  `${LICENSE_DIFFS_DIR}/${LICENSE_DIFF_QUEUE_FILE}: queue item ${item.id} hashes do not match diff record`,
                );
              }
            }
            if (item.sourceId && sourceIds.size > 0 && !sourceIds.has(item.sourceId)) {
              errors.push(
                `${LICENSE_DIFFS_DIR}/${LICENSE_DIFF_QUEUE_FILE}: unknown sourceId ${item.sourceId}`,
              );
            }
            if (item.familyId && !familyIds.has(item.familyId)) {
              errors.push(
                `${LICENSE_DIFFS_DIR}/${LICENSE_DIFF_QUEUE_FILE}: unknown familyId ${item.familyId}`,
              );
            }
            if (item.versionId && !versionIds.has(item.versionId)) {
              errors.push(
                `${LICENSE_DIFFS_DIR}/${LICENSE_DIFF_QUEUE_FILE}: unknown versionId ${item.versionId}`,
              );
            }
          }
        }
      }
    }
  }

  for (const row of changeRows.conflicts ?? []) {
    const versionId = String(row.versionId);
    const familyId = String(row.familyId);
    if (!versionIds.has(versionId)) {
      errors.push(`changes/conflicts.json: unknown versionId ${versionId}`);
    }
    if (!familyIds.has(familyId)) {
      errors.push(`changes/conflicts.json: unknown familyId ${familyId}`);
    }
    for (const id of row.evidenceIds as string[]) {
      if (!evidenceIds.has(id)) {
        errors.push(`changes/conflicts.json: missing evidence ${id}`);
      }
    }
    const licenseDiff = row.licenseDiff as
      | { queueItemId: string; diffId: string }
      | undefined;
    if (licenseDiff) {
      const report = diffReports.get(licenseDiff.diffId);
      if (!report) {
        errors.push(
          `changes/conflicts.json: licenseDiff references unknown diff ${licenseDiff.diffId}`,
        );
      } else {
        if (report.queueItemId !== licenseDiff.queueItemId) {
          errors.push(
            `changes/conflicts.json: licenseDiff queueItemId ${licenseDiff.queueItemId} does not match diff ${licenseDiff.diffId}`,
          );
        }
        const queueItem = diffQueueItems.get(licenseDiff.queueItemId);
        if (!queueItem) {
          errors.push(
            `changes/conflicts.json: licenseDiff references unknown queue item ${licenseDiff.queueItemId}`,
          );
        } else if (queueItem.diffId !== licenseDiff.diffId) {
          errors.push(
            `changes/conflicts.json: licenseDiff queue item ${licenseDiff.queueItemId} references diff ${queueItem.diffId}`,
          );
        }
        const hashes = new Set((row.hashes as string[]) ?? []);
        if (!hashes.has(report.beforeHash) || !hashes.has(report.afterHash)) {
          errors.push(
            `changes/conflicts.json: licenseDiff ${licenseDiff.diffId} hashes do not match conflict hashes`,
          );
        }
      }
    }
  }

  {
    const historyFiles = await listJson(join(getDataDir(), 'history', 'monitor'));
    for (const file of historyFiles) {
      const raw = await readFile(file, 'utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        errors.push(`${file}: invalid JSON (${String(error)})`);
        continue;
      }
      const result = parseWithSchema(HistoryMonitorSnapshotRecord, parsed);
      if (!result.success) {
        errors.push(
          `${file}: schema error: ${result.error?.issues.map((i) => i.message).join('; ') ?? 'invalid'}`,
        );
        continue;
      }
      const snapshot = result.data as { date: string };
      const fileName = file.split('/').pop();
      if (fileName !== `${snapshot.date}.json`) {
        errors.push(`${file}: filename does not match snapshot date ${snapshot.date}`);
      }
      if (stableStringify(parsed) !== raw) {
        errors.push(`${file}: not deterministic`);
      }
    }
  }

  {
    const historyFiles = await listJson(join(getDataDir(), HISTORY_RELEASES_DIR));
    let previous: { release: string; generatedAt: string } | undefined;
    const seenReleases = new Set<string>();
    for (const file of historyFiles) {
      const fileName = file.split('/').pop() ?? file;
      const raw = await readFile(file, 'utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        errors.push(`${HISTORY_RELEASES_DIR}/${fileName}: invalid JSON (${String(error)})`);
        continue;
      }
      const snapshotErrors = validateReleaseSnapshotFile({
        fileName,
        raw,
        parsed,
        familyIds,
        previous,
      });
      errors.push(...snapshotErrors);
      if (snapshotErrors.length > 0) continue;
      const snapshot = parsed as { release: string; generatedAt: string };
      if (seenReleases.has(snapshot.release)) {
        errors.push(`${HISTORY_RELEASES_DIR}/${fileName}: duplicate release ${snapshot.release}`);
      }
      seenReleases.add(snapshot.release);
      previous = { release: snapshot.release, generatedAt: snapshot.generatedAt };
    }
  }

  {
    const indexPath = join(getDataDir(), LICENSE_SNAPSHOTS_DIR, LICENSE_SNAPSHOT_INDEX_FILE);
    let raw: string | null = null;
    try {
      raw = await readFile(indexPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        errors.push(`${LICENSE_SNAPSHOTS_DIR}/${LICENSE_SNAPSHOT_INDEX_FILE}: ${String(error)}`);
      }
    }
    let paragraphs: Record<string, string> | undefined;
    const paragraphsPath = join(
      getDataDir(),
      LICENSE_SNAPSHOTS_DIR,
      LICENSE_SNAPSHOT_PARAGRAPHS_FILE,
    );
    let paragraphsRaw: string | null = null;
    try {
      paragraphsRaw = await readFile(paragraphsPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        errors.push(`${LICENSE_SNAPSHOTS_DIR}/${LICENSE_SNAPSHOT_PARAGRAPHS_FILE}: ${String(error)}`);
      }
    }
    if (paragraphsRaw !== null) {
      let parsedParagraphs: unknown;
      try {
        parsedParagraphs = JSON.parse(paragraphsRaw);
      } catch (error) {
        errors.push(
          `${LICENSE_SNAPSHOTS_DIR}/${LICENSE_SNAPSHOT_PARAGRAPHS_FILE}: invalid JSON (${String(error)})`,
        );
      }
      if (parsedParagraphs !== undefined) {
        if (stableStringify(parsedParagraphs) !== paragraphsRaw) {
          errors.push(
            `${LICENSE_SNAPSHOTS_DIR}/${LICENSE_SNAPSHOT_PARAGRAPHS_FILE}: not deterministic (run license-snapshot capture to rewrite)`,
          );
        }
        const sidecarResult = parseWithSchema(LicenseSnapshotParagraphsSchema, parsedParagraphs);
        if (!sidecarResult.success) {
          errors.push(
            `${LICENSE_SNAPSHOTS_DIR}/${LICENSE_SNAPSHOT_PARAGRAPHS_FILE}: schema error: ${sidecarResult.error?.issues.map((i) => i.message).join('; ') ?? 'invalid'}`,
          );
        } else {
          paragraphs = (sidecarResult.data as { paragraphs: Record<string, string> }).paragraphs;
        }
      }
    }
    if (raw !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        errors.push(
          `${LICENSE_SNAPSHOTS_DIR}/${LICENSE_SNAPSHOT_INDEX_FILE}: invalid JSON (${String(error)})`,
        );
      }
      if (parsed !== undefined) {
        if (stableStringify(parsed) !== raw) {
          errors.push(
            `${LICENSE_SNAPSHOTS_DIR}/${LICENSE_SNAPSHOT_INDEX_FILE}: not deterministic (run license-snapshot capture to rewrite)`,
          );
        }
        const result = parseWithSchema(LicenseSnapshotIndexSchema, parsed);
        if (!result.success) {
          errors.push(
            `${LICENSE_SNAPSHOTS_DIR}/${LICENSE_SNAPSHOT_INDEX_FILE}: schema error: ${result.error?.issues.map((i) => i.message).join('; ') ?? 'invalid'}`,
          );
        } else {
          const evidenceById = new Map(evidence.map((item) => [item.id, item]));
          const evidenceHashSet = new Set(evidence.map((item) => item.contentHash));
          const seenSnapshotIds = new Set<string>();
          for (const snapshot of result.data as Array<{ id: string }>) {
            if (seenSnapshotIds.has(snapshot.id)) {
              errors.push(
                `${LICENSE_SNAPSHOTS_DIR}/${LICENSE_SNAPSHOT_INDEX_FILE}: duplicate snapshot id ${snapshot.id}`,
              );
            }
            seenSnapshotIds.add(snapshot.id);
            for (const issue of validateLicenseSnapshot(snapshot, {
              evidenceIds,
              evidenceHashes: evidenceHashSet,
              evidenceById,
              paragraphs,
            })) {
              errors.push(
                `${LICENSE_SNAPSHOTS_DIR}/${LICENSE_SNAPSHOT_INDEX_FILE}: ${snapshot.id}: ${issue}`,
              );
            }
          }
        }
      }
    }
  }

  {
    const reviewFiles = await listJson(join(getDataDir(), REVIEW_HISTORY_DIR));
    const seenReviewIds = new Set<string>();
    for (const file of reviewFiles) {
      const raw = await readFile(file, 'utf8');
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        errors.push(`${file}: invalid JSON (${String(error)})`);
        continue;
      }
      const issues = validateReviewEvent(parsed, { familyIds, versionIds, evidenceIds });
      for (const issue of issues) errors.push(`${file}: ${issue}`);
      if (issues.length > 0) continue;
      const event = parsed as ReviewEvent;
      const fileName = file.split('/').pop();
      if (fileName !== `${event.id}.json`) {
        errors.push(`${file}: filename does not match review event id ${event.id}`);
      }
      if (seenReviewIds.has(event.id)) errors.push(`history/reviews: duplicate id ${event.id}`);
      seenReviewIds.add(event.id);
      if (stableStringify(parsed) !== raw) {
        errors.push(`${file}: not deterministic (run normalize to rewrite)`);
      }
    }
  }

  const normalizedNames = new Map<string, string>();
  const versionsByFamily = new Set(versions.map((item) => item.fontFamilyId));
  for (const family of families) {
    const owner = normalizedNames.get(family.normalizedName);
    if (owner) {
      errors.push(
        `family ${family.id}: duplicate normalizedName "${family.normalizedName}" (also ${owner})`,
      );
    } else {
      normalizedNames.set(family.normalizedName, family.id);
    }
    if (!versionsByFamily.has(family.id)) {
      errors.push(`family ${family.id}: requires at least 1 version`);
    }
    if (family.tier === 'catalog') {
      if (!family.officialUrl) errors.push(`family ${family.id}: catalog requires officialUrl`);
      if (!family.popularity) errors.push(`family ${family.id}: catalog requires popularity`);
    }
  }

  {
    const aliasOwners = new Map<string, string>();
    for (const family of families) {
      for (const alias of family.aliases) {
        const key = normalizeAliasKey(alias);
        if (!key) continue;
        const owner = aliasOwners.get(key);
        if (owner && owner !== family.id) {
          errors.push(
            `family ${family.id}: alias "${alias}" collides with family ${owner}`,
          );
        } else {
          aliasOwners.set(key, family.id);
        }
      }
    }

    const path = join(getDataDir(), 'aliases.json');
    let raw: string | null = null;
    try {
      raw = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        errors.push(`aliases.json: ${String(error)}`);
      }
    }
    if (raw !== null) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        errors.push(`aliases.json: invalid JSON (${String(error)})`);
        parsed = undefined;
      }
      if (parsed !== undefined) {
        if (!Array.isArray(parsed)) {
          errors.push('aliases.json: expected a JSON array');
        } else {
          if (stableStringify(parsed) !== raw) {
            errors.push('aliases.json: not deterministic (rewrite with normalize JSON formatting)');
          }
          const seenAliases = new Map<string, string>();
          for (const record of parsed) {
            const result = parseWithSchema(ALL_SCHEMAS.aliases, record);
            if (!result.success) {
              errors.push(
                `aliases.json: schema error: ${result.error?.issues.map((i) => i.message).join('; ') ?? 'invalid'}`,
              );
              continue;
            }
            const entry = result.data as Alias;
            const familyKey = normalizeAliasKey(entry.family);
            const aliasKey = normalizeAliasKey(entry.alias);
            const family = families.find((item) => item.normalizedName === familyKey);
            if (!family) {
              errors.push(
                `aliases.json: alias "${entry.alias}" references unknown family "${entry.family}"`,
              );
              continue;
            }
            if (!aliasKey) {
              errors.push(`aliases.json: alias for family ${family.id} is empty`);
              continue;
            }
            if (aliasKey === family.normalizedName) {
              errors.push(`aliases.json: alias "${entry.alias}" duplicates family name ${family.name}`);
            }
            const existingOwner = normalizedNames.get(aliasKey);
            if (existingOwner && existingOwner !== family.id) {
              const ownerName =
                families.find((item) => item.id === existingOwner)?.name ?? existingOwner;
              errors.push(
                `aliases.json: alias "${entry.alias}" collides with family name ${ownerName}`,
              );
            }
            if (seenAliases.has(aliasKey)) {
              errors.push(
                `aliases.json: duplicate alias "${entry.alias}" (also ${seenAliases.get(aliasKey)})`,
              );
            } else {
              seenAliases.set(aliasKey, family.id);
            }
            const aliasOwner = aliasOwners.get(aliasKey);
            if (aliasOwner && aliasOwner !== family.id) {
              errors.push(
                `aliases.json: alias "${entry.alias}" collides with existing alias of family ${aliasOwner}`,
              );
            }
            if (!family.aliases.some((alias) => normalizeAliasKey(alias) === aliasKey)) {
              errors.push(
                `aliases.json: alias "${entry.alias}" not applied to family ${family.name} (run normalize)`,
              );
            }
          }
        }
      }
    }
  }

  for (const version of versions) {
    if (!familyIds.has(version.fontFamilyId)) {
      errors.push(`version ${version.id}: missing family ${version.fontFamilyId}`);
    }
    if (version.evidenceIds.length === 0) {
      errors.push(`version ${version.id}: requires at least 1 evidence record`);
    }
    for (const id of version.evidenceIds) {
      if (!evidenceIds.has(id)) errors.push(`version ${version.id}: missing evidence ${id}`);
    }
    if (version.verificationStatus === 'conflicting' && !version.conflict) {
      errors.push(`version ${version.id}: conflicting requires curated conflict metadata`);
    }
    if (
      version.verificationStatus === 'conflicting' &&
      version.conflict?.materiality === 'non_substantive'
    ) {
      errors.push(`version ${version.id}: conflicting requires substantive conflict metadata`);
    }
    if (version.verificationStatus !== 'conflicting' && version.conflict) {
      errors.push(`version ${version.id}: conflict metadata requires conflicting status`);
    }
  }
  for (const file of fontFiles) {
    if (!versionIds.has(file.fontVersionId)) {
      errors.push(`file ${file.id}: missing version ${file.fontVersionId}`);
    }
    if (!file.sourceUrl) errors.push(`file ${file.id}: requires sourceUrl`);
    if (!file.sha256) errors.push(`file ${file.id}: requires sha256`);
  }
  for (const rule of rules) {
    if (!versionIds.has(rule.fontVersionId)) errors.push(`rule ${rule.id}: missing version`);
    if (!licenseIds.has(rule.licenseId)) errors.push(`rule ${rule.id}: missing license`);
    if (rule.fontFileId) {
      const file = filesById.get(rule.fontFileId);
      if (!file) {
        errors.push(`rule ${rule.id}: missing file ${rule.fontFileId}`);
      } else if (file.fontVersionId !== rule.fontVersionId) {
        errors.push(`rule ${rule.id}: file ${rule.fontFileId} belongs to another version`);
      }
    }
    if (rule.status === 'conditional' && rule.conditions.length === 0) {
      errors.push(`rule ${rule.id}: conditional without conditions`);
    }
    if (rule.status === 'allowed' && rule.evidenceIds.length === 0) {
      errors.push(`rule ${rule.id}: allowed without evidence`);
    }
    if (rule.status === 'restricted' && rule.evidenceIds.length === 0) {
      errors.push(`rule ${rule.id}: restricted without evidence`);
    }
    if (rule.status === 'conflicting') {
      if (rule.evidenceIds.length < 2) {
        errors.push(`rule ${rule.id}: conflicting requires at least 2 evidence records`);
      }
      const ruleHashes = new Set(
        rule.evidenceIds.map((id) => evidenceHashes.get(id)).filter(Boolean),
      );
      if (ruleHashes.size < 2) {
        errors.push(`rule ${rule.id}: conflicting requires evidence with at least 2 distinct content hashes`);
      }
      if (rule.conditions.length === 0) {
        errors.push(`rule ${rule.id}: conflicting requires conditions describing the conflict`);
      }
      if (rule.reviewedAt !== null) {
        errors.push(`rule ${rule.id}: conflicting must keep reviewedAt null until human review`);
      }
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

  for (const correction of corrections) {
    if (!familyIds.has(correction.familyId)) {
      errors.push(`correction ${correction.id}: missing family ${correction.familyId}`);
    }
    if (correction.versionId && !versionIds.has(correction.versionId)) {
      errors.push(`correction ${correction.id}: missing version ${correction.versionId}`);
    }
    if (!evidenceIds.has(correction.evidenceId)) {
      errors.push(`correction ${correction.id}: missing evidence ${correction.evidenceId}`);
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

  try {
    const raw = await readFile(join(getDataDir(), 'manifest.json'), 'utf8');
    const parsed = JSON.parse(raw);
    const manifestResult = parseWithSchema(ALL_SCHEMAS.manifest, parsed);
    if (!manifestResult.success) {
      errors.push(
        `manifest.json: schema error: ${manifestResult.error?.issues.map((i) => i.message).join('; ') ?? 'invalid'}`,
      );
    } else {
      const manifest = manifestResult.data as { metrics?: unknown };
      if (manifest.metrics === undefined) {
        errors.push('manifest.json: metrics missing (run npm run metrics)');
      } else {
        const computed = await computeMetrics();
        if (stableStringify(manifest.metrics) !== stableStringify(computed)) {
          errors.push('manifest.json: metrics are stale (run npm run metrics)');
        }
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      errors.push(`manifest.json: ${String(error)}`);
    }
  }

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
  const commitChecked = new Set<string>();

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
      commitChecked.add(source.id);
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
  // 修复 knownHashes 基线丢失：从 candidates 的 evidenceIds 聚合已知 hash，
  // 而不是仅从 evidence.sourceId 匹配（fetch 按内容 hash 去重后 evidence 只归属首个抓取来源）。
  const evidence = await loadCollection<Evidence>('evidence');
  let candidates: Array<{ sourceId: string; evidenceIds?: string[] }> = [];
  try {
    candidates = await readJson(join(getDataDir(), 'imports', 'candidates.json'));
  } catch {
    // candidates.json 可能不存在（首次运行）
  }
  const evidenceById = new Map(evidence.map((item) => [item.id, item]));
  const licenseWatch: Array<{
    sourceId: string;
    url: string;
    knownHashes: string[];
    currentHash: string | null;
    normalizedHash: string | null;
    changed: boolean;
    linkStatus: 'ok' | 'unavailable';
    consecutiveFailures: number;
    detail?: string;
    checkedAt: string;
  }> = [];
  const licenseChecked = new Set<string>();

  // 加载上一轮 license-hashes.json 以获取 consecutiveFailures 计数
  let previousWatch: Array<{ sourceId: string; consecutiveFailures?: number; linkStatus?: string }> = [];
  try {
    previousWatch = await readJson(join(getDataDir(), 'changes', 'license-hashes.json'));
  } catch {
    // 首次运行
  }
  const previousBySource = new Map(previousWatch.map((row) => [row.sourceId, row]));

  for (const source of sources) {
    // 从 candidates 聚合该来源的所有已知 hash（修复基线丢失）
    const candidateEvidenceIds = candidates
      .filter((c) => c.sourceId === source.id && c.evidenceIds)
      .flatMap((c) => c.evidenceIds!);
    const directEvidenceHashes = evidence
      .filter((item) => item.sourceId === source.id && item.sourceType === 'license_file')
      .map((item) => item.contentHash);
    const candidateEvidenceHashes = candidateEvidenceIds
      .map((id) => evidenceById.get(id))
      .filter((item): item is Evidence => item != null && item.sourceType === 'license_file')
      .map((item) => item.contentHash);
    const known = [...new Set([...directEvidenceHashes, ...candidateEvidenceHashes])];

    const prevRow = previousBySource.get(source.id);
    const prevFailures = prevRow?.consecutiveFailures ?? 0;

    const row = {
      sourceId: source.id,
      url: source.licenseUrl,
      knownHashes: known,
      currentHash: null as string | null,
      normalizedHash: null as string | null,
      changed: false,
      linkStatus: 'unavailable' as 'ok' | 'unavailable',
      consecutiveFailures: 0,
      detail: undefined as string | undefined,
      checkedAt: now(),
    };
    try {
      const result = await safeFetchText(source.licenseUrl, { maxBytes: 2_000_000 });
      row.linkStatus = 'ok';
      row.currentHash = result.sha256;
      // 规范化空白后比较：CRLF→LF、trim 每行末尾空白、trim 整体末尾
      const normalized = result.text.replace(/\r\n/g, '\n').split('\n').map((l) => l.trimEnd()).join('\n').trim();
      row.normalizedHash = sha256(normalized);
      // 先用规范化 hash 比较（减少纯格式误报），再用原始 hash 比较
      const knownNormalized = known.length > 0;
      row.changed = knownNormalized && !known.includes(result.sha256) && !known.includes(row.normalizedHash);
      row.consecutiveFailures = 0;
    } catch (error) {
      // 区分 404（立即标记 unavailable）与 5xx/429/超时（连续失败才标记）
      const message = error instanceof Error ? error.message : String(error);
      const is404 = message.includes('404');
      if (is404) {
        row.consecutiveFailures = prevFailures + 1;
        row.detail = message;
      } else {
        // 5xx/429/超时：连续 2 次失败才标记 unavailable
        row.consecutiveFailures = prevFailures + 1;
        if (row.consecutiveFailures >= 2) {
          row.detail = message;
        } else {
          // 暂时标记为 ok（避免瞬时抖动误报），但记录失败计数
          row.linkStatus = 'ok';
          row.detail = `transient failure (${row.consecutiveFailures}/2): ${message}`;
        }
      }
    }
    if (row.changed || (row.linkStatus === 'unavailable' && row.consecutiveFailures >= 2)) {
      console.warn(
        `monitor ${source.id}: ${row.linkStatus === 'unavailable' ? `link unavailable after ${row.consecutiveFailures} failures (${row.detail ?? 'error'})` : 'license hash changed'}`,
      );
    }
    if (row.linkStatus === 'ok') licenseChecked.add(source.id);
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

  // D9：漂移事件历史（检测 → 解决）。commit 漂移在重 pin 后解决，License hash 变化
  // 在 evidence 重新抓取后解决；两者都以数据集更新为终点，用于计算处理时延中位数。
  type DriftKind = 'commit' | 'license_hash';
  interface DriftEvent {
    sourceId: string;
    kind: DriftKind;
    firstDetectedAt: string;
    lastSeenAt: string;
    resolvedAt: string | null;
    detail?: string;
  }
  const driftPath = join(getDataDir(), 'changes', 'drift-events.json');
  let previousDrift: DriftEvent[] = [];
  try {
    previousDrift = await readJson<DriftEvent[]>(driftPath);
  } catch {
    // 首次运行
  }
  const activeDrift = new Map<string, DriftEvent>();
  for (const event of previousDrift.filter((item) => !item.resolvedAt)) {
    activeDrift.set(`${event.sourceId}:${event.kind}`, event);
  }
  const currentDrift: Array<{ sourceId: string; kind: DriftKind; detail?: string }> = [];
  for (const change of changes) {
    currentDrift.push({
      sourceId: change.sourceId,
      kind: 'commit',
      detail: `${change.pinned ?? 'none'} → ${change.latest ?? 'unknown'}`,
    });
  }
  for (const row of licenseWatch) {
    if (row.changed) {
      currentDrift.push({ sourceId: row.sourceId, kind: 'license_hash' });
    }
  }
  const driftRunAt = now();
  const nextDrift: DriftEvent[] = [];
  const seenDrift = new Set<string>();
  for (const current of currentDrift) {
    const key = `${current.sourceId}:${current.kind}`;
    if (seenDrift.has(key)) continue;
    seenDrift.add(key);
    const previous = activeDrift.get(key);
    nextDrift.push({
      sourceId: current.sourceId,
      kind: current.kind,
      firstDetectedAt: previous?.firstDetectedAt ?? driftRunAt,
      lastSeenAt: driftRunAt,
      resolvedAt: null,
      ...(current.detail ? { detail: current.detail } : {}),
    });
    activeDrift.delete(key);
  }
  for (const event of activeDrift.values()) {
    // 本轮抓取失败时保留未解决状态，避免瞬时网络抖动误判为已解决。
    const checked = event.kind === 'commit'
      ? commitChecked.has(event.sourceId)
      : licenseChecked.has(event.sourceId);
    nextDrift.push(checked ? { ...event, resolvedAt: driftRunAt } : event);
  }
  nextDrift.sort(
    (a, b) =>
      a.sourceId.localeCompare(b.sourceId) ||
      a.kind.localeCompare(b.kind) ||
      a.firstDetectedAt.localeCompare(b.firstDetectedAt),
  );
  await writeJson(driftPath, nextDrift);

  const licenseChanged = licenseWatch.filter((row) => row.changed).length;
  const unavailable = licenseWatch.filter((row) => row.linkStatus === 'unavailable' && row.consecutiveFailures >= 2).length;
  const emptyKnownHashes = licenseWatch.filter((row) => row.knownHashes.length === 0).length;
  const transientFailures = licenseWatch.filter((row) => row.linkStatus === 'ok' && row.consecutiveFailures > 0).length;
  const newReleases = releaseRows.filter((row) => row.newRelease).length;
  const openDrift = nextDrift.filter((event) => !event.resolvedAt).length;
  const snapshotDate = driftRunAt.slice(0, 10);
  const historyPath = join(getDataDir(), 'history', 'monitor', `${snapshotDate}.json`);
  let historyExists = true;
  try {
    await readFile(historyPath, 'utf8');
  } catch {
    historyExists = false;
  }
  // 按日归档，每轮只保留当天首份快照，避免 6 小时一次运行制造冗余历史文件。
  if (!historyExists) {
    await writeJson(historyPath, {
      date: snapshotDate,
      generatedAt: driftRunAt,
      sourcesChecked: commitChecked.size,
      pendingSources: changes.length,
      licenseChanges: licenseChanged,
      unavailableLinks: unavailable,
      newReleases,
      openDriftEvents: openDrift,
      resolvedDriftEvents: nextDrift.filter((event) => event.resolvedAt !== null).length,
      emptyKnownHashes,
      transientFailures,
    });
  }
  await syncReviewHistory();
  console.log(
    `monitor: ${changes.length} commit change(s), ${licenseChanged} license hash change(s), ${unavailable} unavailable link(s), ${newReleases} new release(s), ${openDrift} open drift event(s) → datasets/changes/ + history/monitor/`,
  );
  if (emptyKnownHashes > 0 || transientFailures > 0) {
    console.log(
      `monitor observability: ${emptyKnownHashes} source(s) with empty knownHashes baseline, ${transientFailures} transient failure(s) (not yet marked unavailable)`,
    );
  }
}

export interface MetricsSnapshot {
  d1SourceTraceability: number;
  d2VersionBinding: number;
  d2bFileBinding: number;
  d9DriftResolutionDays: number | null;
  d9ResolvedDriftEvents: number;
  d9OpenDriftEvents: number;
}

export async function computeMetrics(): Promise<MetricsSnapshot> {
  const [families, evidence, versions, rules, files] = await Promise.all([
    loadCollection<Family>('families'),
    loadCollection<Evidence>('evidence'),
    loadCollection<Version>('versions'),
    loadCollection<UsageRule>('usage-rules'),
    loadCollection<FontFile>('files'),
  ]);

  // D1 来源可追溯占比：evidence 的 sourceUrl/finalUrl 指向官方域且为 https。
  const OFFICIAL_HOSTS = new Set([
    'github.com',
    'raw.githubusercontent.com',
    'objects.githubusercontent.com',
    'fonts.google.com',
    'fonts.gstatic.com',
    'spdx.org',
    // Canonical 的商标政策是 Ubuntu 字体的官方附加条款来源。
    'canonical.com',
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

  // D2b 文件级绑定：deep 版本中至少有一个 FontFile 记录的比例。
  const deepFamilyIds = new Set(
    families.filter((item) => (item.tier ?? 'deep') !== 'catalog').map((item) => item.id),
  );
  const deepVersions = versions.filter((item) => deepFamilyIds.has(item.fontFamilyId));
  const versionsWithFiles = new Set(files.map((item) => item.fontVersionId));
  const d2b = deepVersions.length === 0
    ? 1
    : deepVersions.filter((item) => versionsWithFiles.has(item.id)).length / deepVersions.length;

  const round4 = (value: number): number => Math.round(value * 10000) / 10000;

  // D9：漂移检测 → 解决的日中位天数。仅统计已解决事件；无事件时输出 null。
  let driftEvents: Array<{ firstDetectedAt: string; resolvedAt: string | null }> = [];
  try {
    driftEvents = await readJson(join(getDataDir(), 'changes', 'drift-events.json'));
  } catch {
    // 未运行过 monitor
  }
  const resolvedDays = driftEvents
    .filter((event) => event.resolvedAt)
    .map((event) => {
      const detected = new Date(event.firstDetectedAt).getTime();
      const resolved = new Date(event.resolvedAt as string).getTime();
      return detected && resolved ? Math.max(0, (resolved - detected) / 86_400_000) : null;
    })
    .filter((days): days is number => days !== null)
    .sort((a, b) => a - b);
  const medianDays = resolvedDays.length
    ? round4(
        resolvedDays.length % 2
          ? resolvedDays[(resolvedDays.length - 1) / 2]
          : (resolvedDays[resolvedDays.length / 2 - 1] + resolvedDays[resolvedDays.length / 2]) / 2,
      )
    : null;

  return {
    d1SourceTraceability: round4(d1),
    d2VersionBinding: round4(d2),
    d2bFileBinding: round4(d2b),
    d9DriftResolutionDays: medianDays,
    d9ResolvedDriftEvents: resolvedDays.length,
    d9OpenDriftEvents: driftEvents.filter((event) => !event.resolvedAt).length,
  };
}

export async function metrics(): Promise<MetricsSnapshot> {
  const next = await computeMetrics();
  const manifest = await readJson<Manifest>(join(getDataDir(), 'manifest.json'));
  // 数值不变时不写 manifest：重跑输出保持稳定（可复现门禁）。
  if (stableStringify(manifest.metrics ?? null) !== stableStringify(next)) {
    manifest.metrics = next;
    await writeJson(join(getDataDir(), 'manifest.json'), manifest);
  }
  console.log(
    `metrics: D1 source traceability ${(next.d1SourceTraceability * 100).toFixed(2)}%, D2 version binding ${(next.d2VersionBinding * 100).toFixed(2)}%, D2b file binding ${(next.d2bFileBinding * 100).toFixed(2)}%, D9 drift resolution ${next.d9DriftResolutionDays === null ? 'n/a' : `${next.d9DriftResolutionDays.toFixed(2)}d`} (${next.d9ResolvedDriftEvents} resolved / ${next.d9OpenDriftEvents} open) → manifest.json`,
  );
  return next;
}

const FONT_FILE_FORMATS: Record<string, FontFile['format']> = {
  '.ttf': 'ttf',
  '.otf': 'otf',
  '.woff': 'woff',
  '.woff2': 'woff2',
};

const MAX_FILES_PER_VERSION = 6;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_VERSION_BYTES = 60 * 1024 * 1024;

interface GitHubRawRef {
  owner: string;
  repo: string;
  commit: string;
  path: string;
}

interface GitHubEntry {
  path: string;
  size: number;
}

function parseRawGitHubUrl(url: string): GitHubRawRef | null {
  const match = url.match(
    /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([0-9a-f]{7,40})\/(.+?)(?:[?#].*)?$/i,
  );
  if (!match) return null;
  let path = match[4];
  try {
    path = decodeURIComponent(path);
  } catch {
    // 保留原始路径
  }
  return { owner: match[1], repo: match[2], commit: match[3], path };
}

function fontFileFormat(path: string): FontFile['format'] | null {
  const ext = path.toLowerCase().match(/\.[a-z0-9]+$/)?.[0];
  return ext ? FONT_FILE_FORMATS[ext] ?? null : null;
}

function rawGitHubUrl(ref: GitHubRawRef, path: string): string {
  const encoded = path.split('/').map((segment) => encodeURIComponent(segment)).join('/');
  return `https://raw.githubusercontent.com/${ref.owner}/${ref.repo}/${ref.commit}/${encoded}`;
}

function githubHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'fontledger-import-files',
  };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return headers;
}

async function githubJson<T>(url: string): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let response: Response | undefined;
    try {
      response = await globalThis.fetch(url, { headers: githubHeaders() });
    } catch (error) {
      lastError = error;
    }
    if (response) {
      if (response.ok) {
        try {
          return (await response.json()) as T;
        } catch (error) {
          lastError = error;
        }
      } else {
        const error = new Error(`GitHub API ${response.status} ${url}`);
        const retryable = response.status === 403 || response.status === 429 || response.status >= 500;
        if (!retryable) throw error;
        lastError = error;
      }
    }
    await sleep(500 * (attempt + 1));
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function listDirectoryFiles(ref: GitHubRawRef, dir: string): Promise<GitHubEntry[]> {
  const encoded = dir.split('/').filter(Boolean).map((segment) => encodeURIComponent(segment)).join('/');
  const url = `https://api.github.com/repos/${ref.owner}/${ref.repo}/contents/${encoded}?ref=${ref.commit}`;
  try {
    const data = await githubJson<Array<{ path: string; type: string; size?: number }>>(url);
    if (!Array.isArray(data)) return [];
    return data
      .filter((entry) => entry.type === 'file')
      .map((entry) => ({ path: entry.path, size: entry.size ?? 0 }));
  } catch (error) {
    if (error instanceof Error && error.message.includes('404')) return [];
    throw error;
  }
}

async function listTreeFiles(ref: GitHubRawRef): Promise<GitHubEntry[]> {
  const url = `https://api.github.com/repos/${ref.owner}/${ref.repo}/git/trees/${ref.commit}?recursive=1`;
  const data = await githubJson<{
    tree?: Array<{ path: string; type: string; size?: number }>;
    truncated?: boolean;
  }>(url);
  if (data.truncated) throw new Error(`tree truncated for ${ref.owner}/${ref.repo}`);
  return (data.tree ?? [])
    .filter((entry) => entry.type === 'blob')
    .map((entry) => ({ path: entry.path, size: entry.size ?? 0 }));
}

// 大仓库的 recursive tree 会被截断：回退到仓库根 + 常见字体目录的一层清单。
async function shallowRepoFontEntries(ref: GitHubRawRef): Promise<GitHubEntry[]> {
  const url = `https://api.github.com/repos/${ref.owner}/${ref.repo}/contents?ref=${ref.commit}`;
  const root = await githubJson<Array<{ path: string; type: string; size?: number }>>(url);
  const entries: GitHubEntry[] = (root ?? [])
    .filter((entry) => entry.type === 'file')
    .map((entry) => ({ path: entry.path, size: entry.size ?? 0 }));
  const fontDir = /^(font|fonts|ttf|otf|build|dist|output|variable)$/i;
  for (const dir of (root ?? []).filter((entry) => entry.type === 'dir' && fontDir.test(entry.path))) {
    entries.push(...(await listDirectoryFiles(ref, dir.path)));
  }
  return entries;
}

async function listTreeOrShallow(ref: GitHubRawRef): Promise<GitHubEntry[]> {
  try {
    return await listTreeFiles(ref);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('tree truncated')) throw error;
    return shallowRepoFontEntries(ref);
  }
}

function rankFontPath(path: string): number {
  const lower = path.toLowerCase();
  const base = lower.split('/').pop() ?? lower;
  let rank = 0;
  if (lower.includes('variable') || /\[[a-z,]+\]/.test(lower) || /-vf\./.test(lower)) rank -= 3;
  if (base.includes('regular')) rank -= 2;
  return rank;
}

function pickFontEntries(entries: GitHubEntry[], familyName: string): GitHubEntry[] {
  const key = normalizeKey(familyName);
  const isFont = (entry: GitHubEntry): boolean => fontFileFormat(entry.path) !== null;
  const matched = entries.filter((entry) => {
    if (!isFont(entry)) return false;
    const base = (entry.path.split('/').pop() ?? '').replace(/\.[^.]+$/, '');
    return normalizeKey(base).startsWith(key);
  });
  const pool = matched.length ? matched : entries.filter(isFont);
  const sorted = pool.sort(
    (a, b) => rankFontPath(a.path) - rankFontPath(b.path) || a.path.localeCompare(b.path),
  );
  const selected: GitHubEntry[] = [];
  let totalBytes = 0;
  for (const entry of sorted) {
    if (selected.length >= MAX_FILES_PER_VERSION) break;
    if (entry.size > MAX_FILE_BYTES) continue;
    if (totalBytes + entry.size > MAX_VERSION_BYTES) continue;
    selected.push(entry);
    totalBytes += entry.size;
  }
  return selected;
}

async function downloadBytes(
  url: string,
  userAgent = 'fontledger-import-files',
): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let retry = true;
    try {
      const response = await globalThis.fetch(url, { headers: { 'user-agent': userAgent } });
      if (response.ok) {
        return Buffer.from(await response.arrayBuffer());
      }
      lastError = new Error(`raw ${response.status} ${url}`);
      retry = response.status === 429 || response.status >= 500;
    } catch (error) {
      lastError = error;
    }
    if (!retry) break;
    await sleep(500 * (attempt + 1));
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function downloadFontFile(
  ref: GitHubRawRef,
  path: string,
): Promise<{ sha256: string; size: number; technical: FontTechnicalProfile }> {
  const bytes = await downloadBytes(rawGitHubUrl(ref, path));
  return {
    sha256: sha256(bytes),
    size: bytes.byteLength,
    technical: extractTechnicalProfile(bytes),
  };
}

export interface ImportFilesOptions {
  family?: string;
  concurrency?: number;
  force?: boolean;
}

export async function importFiles(options: ImportFilesOptions = {}): Promise<void> {
  const candidates = (
    await readJson<Candidate[]>(join(getDataDir(), 'imports', 'candidates.json'))
  ).filter(
    (item) =>
      (item.status ?? 'confirmed') === 'confirmed' && (item.tier ?? 'deep') !== 'catalog',
  );
  const versionsById = new Map(
    (await loadCollection<Version>('versions')).map((item) => [item.id, item]),
  );
  const familyFilter = options.family?.toLowerCase();

  interface ImportTask {
    versionId: string;
    familyName: string;
    ref: GitHubRawRef;
    licenseDir: string;
  }

  const tasks = new Map<string, ImportTask>();
  const unparsable: Array<{ family: string; reason: string }> = [];
  for (const candidate of candidates) {
    if (familyFilter && candidate.name.toLowerCase() !== familyFilter) continue;
    const ref = parseRawGitHubUrl(candidate.licenseUrl);
    if (!ref) {
      unparsable.push({ family: candidate.name, reason: `unsupported license URL: ${candidate.licenseUrl}` });
      continue;
    }
    const versionId = candidateVersionId(candidate);
    if (!versionsById.has(versionId)) continue;
    const licenseDir = ref.path.split('/').slice(0, -1).join('/');
    tasks.set(versionId, { versionId, familyName: candidate.name, ref, licenseDir });
  }

  const dirCache = new Map<string, GitHubEntry[]>();
  const treeCache = new Map<string, GitHubEntry[]>();
  const existing = await loadCollection<FontFile>('files');
  const versionsWithFiles = new Set(existing.map((item) => item.fontVersionId));
  const files: FontFile[] = [];
  const succeeded = new Set<string>();
  const failures: Array<{ versionId: string; family: string; reason: string }> = [];
  let skipped = 0;
  let totalBytes = 0;

  for (const task of [...tasks.values()].sort((a, b) => a.versionId.localeCompare(b.versionId))) {
    // 默认幂等：已有该版本文件记录时跳过；--force 重新抓取。
    if (!options.force && versionsWithFiles.has(task.versionId)) {
      skipped += 1;
      continue;
    }
    try {
      const refKey = `${task.ref.owner}/${task.ref.repo}@${task.ref.commit}`;
      let entries: GitHubEntry[] = [];
      if (task.licenseDir) {
        const dirKey = `${refKey}:${task.licenseDir}`;
        entries = dirCache.get(dirKey) ?? (await listDirectoryFiles(task.ref, task.licenseDir));
        dirCache.set(dirKey, entries);
      }
      let picked = pickFontEntries(entries, task.familyName);
      if (picked.length === 0) {
        const tree = treeCache.get(refKey) ?? (await listTreeOrShallow(task.ref));
        treeCache.set(refKey, tree);
        picked = pickFontEntries(tree, task.familyName);
      }
      if (picked.length === 0) {
        failures.push({ versionId: task.versionId, family: task.familyName, reason: 'no font files found' });
        continue;
      }
      const downloaded = await mapLimit(
        picked,
        options.concurrency ?? 2,
        async (entry) => ({ entry, hash: await downloadFontFile(task.ref, entry.path) }),
      );
      for (const { entry, hash } of downloaded) {
        const format = fontFileFormat(entry.path);
        if (!format) continue;
        files.push({
          id: stableId('file', [task.versionId, entry.path]),
          fontVersionId: task.versionId,
          filename: entry.path.split('/').pop() ?? entry.path,
          format,
          sourceUrl: rawGitHubUrl(task.ref, entry.path),
          sha256: hash.sha256,
          fileSize: hash.size,
          technical: hash.technical,
        });
        totalBytes += hash.size;
      }
      succeeded.add(task.versionId);
    } catch (error) {
      failures.push({
        versionId: task.versionId,
        family: task.familyName,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 本次抓取失败的版本保留旧记录，避免一次网络抖动清空已有元数据。
  const kept = existing.filter((item) => !succeeded.has(item.fontVersionId));
  const all = [...kept, ...files].sort((a, b) => a.id.localeCompare(b.id));
  const filesDir = join(getDataDir(), 'files');
  const { rm } = await import('node:fs/promises');
  await rm(filesDir, { recursive: true, force: true });
  await mkdirCompat(filesDir);
  for (const file of all) await writeJson(join(filesDir, `${file.id}.json`), file);

  await writeJson(join(getDataDir(), 'imports', 'file-import-report.json'), {
    generatedAt: now(),
    versionsProcessed: tasks.size,
    skipped,
    recordsWritten: files.length,
    recordsTotal: all.length,
    totalBytes,
    failures: [...failures, ...unparsable.map((item) => ({ versionId: '', ...item }))],
  });

  console.log(
    `import-files: ${tasks.size} versions (${skipped} skipped), ${files.length} records (${(totalBytes / 1024 / 1024).toFixed(1)} MB), ${failures.length} failed`,
  );
  for (const failure of failures) {
    console.warn(`import-files ${failure.family}: ${failure.reason}`);
  }
}

export interface InspectFilesOptions {
  family?: string;
  id?: string;
  concurrency?: number;
  force?: boolean;
}

export async function inspectFiles(options: InspectFilesOptions = {}): Promise<void> {
  const concurrency = options.concurrency ?? 4;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new Error('inspect-files: concurrency must be an integer between 1 and 32');
  }
  const files = await loadCollection<FontFile>('files');
  const familyFilter = options.family?.trim().toLowerCase();
  let allowedVersionIds: Set<string> | null = null;
  if (familyFilter) {
    const [families, versions] = await Promise.all([
      loadCollection<Family>('families'),
      loadCollection<Version>('versions'),
    ]);
    const matchingFamilyIds = new Set(
      families
        .filter(
          (family) =>
            family.id.toLowerCase() === familyFilter ||
            family.name.toLowerCase() === familyFilter ||
            family.normalizedName.toLowerCase() === familyFilter,
        )
        .map((family) => family.id),
    );
    allowedVersionIds = new Set(
      versions
        .filter((version) => matchingFamilyIds.has(version.fontFamilyId))
        .map((version) => version.id),
    );
  }

  const tasks: FontFile[] = [];
  let skipped = 0;
  for (const file of files) {
    if (options.id && file.id !== options.id) continue;
    if (allowedVersionIds && !allowedVersionIds.has(file.fontVersionId)) continue;
    if (!options.force && file.technical?.status === 'parsed') {
      skipped += 1;
      continue;
    }
    tasks.push(file);
  }

  const mismatches: string[] = [];
  const failures: Array<{ fileId: string; filename: string; reason: string }> = [];
  const updates = await mapLimit(tasks, concurrency, async (file) => {
    if (!file.sourceUrl) {
      return {
        file,
        technical: emptyTechnicalProfile('failed', 'Missing sourceUrl for technical profile'),
      };
    }
    try {
      const bytes = await downloadBytes(file.sourceUrl, 'fontledger-inspect-files');
      const actualHash = sha256(bytes);
      if (file.sha256 && actualHash !== file.sha256) {
        mismatches.push(
          `${file.id} (${file.filename}): expected ${file.sha256}, downloaded ${actualHash}`,
        );
        return null;
      }
      return { file, technical: extractTechnicalProfile(bytes) };
    } catch (error) {
      failures.push({
        fileId: file.id,
        filename: file.filename,
        reason: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  });

  if (mismatches.length > 0) {
    throw new Error(
      `inspect-files: SHA-256 mismatch; no records were updated:\n${mismatches.join('\n')}`,
    );
  }

  const completed = updates.filter(
    (item): item is { file: FontFile; technical: FontTechnicalProfile } => item !== null,
  );
  let parsed = 0;
  let failed = 0;
  const filesDir = join(getDataDir(), 'files');
  for (const { file, technical } of completed) {
    if (technical.status === 'parsed') parsed += 1;
    else failed += 1;
    await writeJson(join(filesDir, `${file.id}.json`), { ...file, technical });
  }

  await writeJson(join(getDataDir(), 'imports', 'file-inspect-report.json'), {
    generatedAt: now(),
    selected: tasks.length,
    skipped,
    updated: completed.length,
    parsed,
    failed,
    downloadFailures: failures,
  });

  console.log(
    `inspect-files: ${tasks.length} selected (${skipped} skipped), ${completed.length} updated (${parsed} parsed, ${failed} failed), ${failures.length} download failed`,
  );
  for (const failure of failures) {
    console.warn(`inspect-files ${failure.fileId} (${failure.filename}): ${failure.reason}`);
  }
}

export interface FreshnessFamily {
  lastVerifiedAt: string | null;
  checkedAt?: string;
  upstreamPending: boolean;
  pendingSince?: string;
  reasons?: string[];
}

export interface FreshnessFile {
  schemaVersion: 1;
  generatedAt: string;
  monitor: {
    checkedAt: string | null;
    pendingSources: number;
    unreachableLinks: number;
    newReleases: number;
  };
  families: Record<string, FreshnessFamily>;
}

async function readChangesFile<T>(name: string): Promise<T[]> {
  try {
    return await readJson<T[]>(join(getDataDir(), 'changes', name));
  } catch {
    return [];
  }
}

export async function buildFreshness(
  families: Family[],
  versions: Version[],
  evidence: Evidence[],
  generatedAt: string,
): Promise<FreshnessFile> {
  const [pending, licenseWatch, releases, driftEvents] = await Promise.all([
    readChangesFile<{ sourceId: string; detectedAt: string; needsPin: boolean }>('pending.json'),
    readChangesFile<{
      sourceId: string;
      changed: boolean;
      linkStatus: 'ok' | 'unavailable';
      checkedAt: string;
    }>('license-hashes.json'),
    readChangesFile<{ sourceId: string; newRelease: boolean; checkedAt: string }>('releases.json'),
    readChangesFile<{ sourceId: string; firstDetectedAt: string; resolvedAt: string | null }>(
      'drift-events.json',
    ),
  ]);
  const evidenceById = new Map(evidence.map((item) => [item.id, item]));
  const pendingBySource = new Map(pending.map((row) => [row.sourceId, row]));
  const licenseBySource = new Map(licenseWatch.map((row) => [row.sourceId, row]));
  const releaseBySource = new Map(releases.map((row) => [row.sourceId, row]));
  const driftBySource = new Map<string, string>();
  for (const event of driftEvents) {
    if (event.resolvedAt) continue;
    const current = driftBySource.get(event.sourceId);
    if (!current || event.firstDetectedAt < current) {
      driftBySource.set(event.sourceId, event.firstDetectedAt);
    }
  }

  const versionsByFamily = new Map<string, Version[]>();
  for (const version of versions) {
    const list = versionsByFamily.get(version.fontFamilyId) || [];
    list.push(version);
    versionsByFamily.set(version.fontFamilyId, list);
  }

  const out: Record<string, FreshnessFamily> = {};
  for (const family of families) {
    const sources = new Set<string>();
    let lastVerifiedAt: string | null = null;
    for (const version of versionsByFamily.get(family.id) || []) {
      for (const id of version.evidenceIds || []) {
        const item = evidenceById.get(id);
        if (!item) continue;
        sources.add(item.sourceId);
        for (const stamp of [item.retrievedAt, item.verifiedAt ?? '']) {
          if (stamp && (!lastVerifiedAt || stamp > lastVerifiedAt)) lastVerifiedAt = stamp;
        }
      }
    }
    const reasons = new Set<string>();
    let checkedAt: string | undefined;
    let pendingSince: string | undefined;
    for (const sourceId of sources) {
      const license = licenseBySource.get(sourceId);
      if (license?.checkedAt && (!checkedAt || license.checkedAt > checkedAt)) {
        checkedAt = license.checkedAt;
      }
      if (pendingBySource.has(sourceId)) reasons.add('commit');
      if (license?.changed) reasons.add('license_hash');
      if (license?.linkStatus === 'unavailable') reasons.add('license_link');
      if (releaseBySource.get(sourceId)?.newRelease) reasons.add('release');
      const since = driftBySource.get(sourceId) ?? pendingBySource.get(sourceId)?.detectedAt;
      if (since && (!pendingSince || since < pendingSince)) pendingSince = since;
    }
    out[family.id] = {
      lastVerifiedAt,
      ...(checkedAt ? { checkedAt } : {}),
      upstreamPending: reasons.size > 0,
      ...(pendingSince && reasons.size > 0 ? { pendingSince } : {}),
      ...(reasons.size ? { reasons: [...reasons].sort() } : {}),
    };
  }

  const checkedStamps = [
    ...licenseWatch.map((row) => row.checkedAt),
    ...releases.map((row) => row.checkedAt),
    ...pending.map((row) => row.detectedAt),
  ].sort();
  return {
    schemaVersion: 1,
    generatedAt,
    monitor: {
      checkedAt: checkedStamps.length ? checkedStamps[checkedStamps.length - 1] : null,
      pendingSources: new Set([...pending.map((row) => row.sourceId)]).size,
      unreachableLinks: licenseWatch.filter((row) => row.linkStatus === 'unavailable').length,
      newReleases: releases.filter((row) => row.newRelease).length,
    },
    families: out,
  };
}

async function loadReleaseInputs() {
  const [families, versions, files, licenses, evidence, rules, corrections] = await Promise.all([
    loadCollection<Family>('families'),
    loadCollection<Version>('versions'),
    loadCollection<FontFile>('files'),
    loadCollection<License>('licenses'),
    loadCollection<Evidence>('evidence'),
    loadCollection<UsageRule>('usage-rules'),
    loadCollection<Correction>('corrections'),
  ]);
  await syncReviewHistory({
    families,
    versions,
    evidence,
    corrections,
  });
  const reviewHistory = (await listReviewEvents()).sort((a, b) => a.id.localeCompare(b.id));
  const licenseSnapshots = (await loadLicenseSnapshots()).sort((a, b) => a.id.localeCompare(b.id));
  const manifest = await readJson<Manifest>(join(getDataDir(), 'manifest.json'));
  return {
    families,
    versions,
    files,
    licenses,
    evidence,
    rules,
    corrections,
    reviewHistory,
    licenseSnapshots,
    manifest,
  };
}

export async function historySnapshot(args: string[] = []): Promise<void> {
  const releaseIndex = args.indexOf('--release');
  const flagValue = releaseIndex >= 0 ? args[releaseIndex + 1] : undefined;
  const releaseTag = (flagValue ?? process.env.RELEASE_TAG ?? '').trim();
  if (!releaseTag) {
    throw new Error('history-snapshot requires --release <data-vX.Y.Z> (or RELEASE_TAG)');
  }
  const inputs = await loadReleaseInputs();
  const generatedAt = inputs.manifest.lastCleanedAt ?? now();
  const bundle = buildReleaseBundle({
    manifest: inputs.manifest,
    generatedAt,
    families: inputs.families,
    versions: inputs.versions,
    files: inputs.files,
    licenses: inputs.licenses,
    evidence: inputs.evidence,
    usageRules: inputs.rules,
    reviewHistory: inputs.reviewHistory,
    licenseSnapshots: inputs.licenseSnapshots,
  });
  const datasetSha256 = datasetBundleSha256(bundle);
  const freshness = await buildFreshness(
    inputs.families,
    inputs.versions,
    inputs.evidence,
    generatedAt,
  );
  const snapshot = buildReleaseSnapshot({
    release: releaseTag,
    datasetSha256,
    generatedAt,
    families: inputs.families,
    versions: inputs.versions,
    evidence: inputs.evidence,
    usageRules: inputs.rules,
    reviewHistory: inputs.reviewHistory,
    licenseSnapshots: inputs.licenseSnapshots,
    corrections: inputs.corrections,
    freshness: freshness.families,
  });
  const result = await writeReleaseSnapshot(snapshot);
  console.log(
    `history-snapshot: ${releaseTag} (${result.written ? 'written' : 'unchanged'}) — ${datasetSha256.slice(0, 16)} → ${result.path}`,
  );
}

export async function release(): Promise<void> {
  const inputs = await loadReleaseInputs();
  const generatedAt = inputs.manifest.lastCleanedAt ?? now();
  const bundle = buildReleaseBundle({
    manifest: inputs.manifest,
    generatedAt,
    families: inputs.families,
    versions: inputs.versions,
    files: inputs.files,
    licenses: inputs.licenses,
    evidence: inputs.evidence,
    usageRules: inputs.rules,
    reviewHistory: inputs.reviewHistory,
    licenseSnapshots: inputs.licenseSnapshots,
  });
  const text = stableStringify(bundle);
  const datasetSha256 = datasetBundleSha256(bundle);
  const releaseSnapshots = await loadReleaseSnapshots();
  if (releaseSnapshots.length > 0) {
    const latest = [...releaseSnapshots].sort(
      (a, b) =>
        Date.parse(a.generatedAt) - Date.parse(b.generatedAt) ||
        a.release.localeCompare(b.release),
    )[releaseSnapshots.length - 1];
    if (latest.datasetSha256 !== datasetSha256) {
      throw new Error(
        `release: current dataset hash ${datasetSha256.slice(0, 16)} does not match latest history snapshot ${latest.release}; run npm run history:snapshot -- --release <tag> and commit datasets/history/releases/`,
      );
    }
  }
  const historyText = stableStringify(buildHistoryArtifact(releaseSnapshots));
  const freshnessText = stableStringify(
    await buildFreshness(inputs.families, inputs.versions, inputs.evidence, generatedAt),
  );
  const { mkdir, writeFile } = await import('node:fs/promises');
  const dist = resolve(process.cwd(), 'dist');
  await mkdir(dist, { recursive: true });
  await writeFile(join(dist, 'dataset.json'), text, 'utf8');
  await writeFile(join(dist, 'freshness.json'), freshnessText, 'utf8');
  await writeFile(join(dist, 'history.json'), historyText, 'utf8');
  await writeFile(
    join(dist, 'SHA256SUMS'),
    `${sha256(text)}  dataset.json\n${sha256(freshnessText)}  freshness.json\n${sha256(historyText)}  history.json\n`,
    'utf8',
  );
  console.log(
    `release: dist/dataset.json (${datasetSha256.slice(0, 16)}), dist/freshness.json (${sha256(freshnessText).slice(0, 16)}), dist/history.json (${sha256(historyText).slice(0, 16)}, ${releaseSnapshots.length} snapshot(s))`,
  );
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
