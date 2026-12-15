import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { normalize, discover, validate, metrics } from './commands.js';
import { getDataDir, setDataDir, sha256, writeJson } from './util.js';

const COMMIT = '9710da1eacb3be272583c3224dcb70f9da6eadbb';
const LICENSE_TEXT = 'OFL-1.1 standard text for a family';

describe('normalize A0 behavior', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-test-'));
    setDataDir(temp);
    await writeJson(join(temp, 'manifest.json'), {
      schemaVersion: '1.0',
      pipelineVersion: '0.1.0',
      lastCleanedAt: null,
      sourcesPinned: 0,
      records: {},
    });
  });

  afterEach(async () => {
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  async function seedCandidate(overrides: Record<string, unknown> = {}): Promise<void> {
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_test',
        sourceId: 'gf-test',
        name: 'Test Sans',
        foundry: 'Google Fonts catalogue',
        licenseUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/testsans/OFL.txt`,
        repositoryUrl: 'https://github.com/google/fonts',
        version: null,
        repositoryCommit: COMMIT,
        expectedLicense: 'OFL-1.1',
        discoveredAt: '2026-12-03T00:00:00.000Z',
        ...overrides,
      },
    ]);
    await writeJson(join(temp, 'evidence', `ev_${sha256(LICENSE_TEXT).slice(0, 24)}.json`), {
      id: `ev_${sha256(LICENSE_TEXT).slice(0, 24)}`,
      sourceId: 'gf-test',
      sourceType: 'license_file',
      sourceUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/testsans/OFL.txt`,
      contentHash: sha256(LICENSE_TEXT),
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
  }

  async function readCollection<T>(dir: string): Promise<T[]> {
    let files: string[];
    try {
      files = await readdir(join(temp, dir));
    } catch {
      return [];
    }
    const out: T[] = [];
    for (const file of files.filter((name) => name.endsWith('.json'))) {
      out.push(JSON.parse(await readFile(join(temp, dir, file), 'utf8')) as T);
    }
    return out;
  }

  async function readJsonArray<T>(path: string): Promise<T[]> {
    return JSON.parse(await readFile(path, 'utf8')) as T[];
  }

  it('stores commit separately and leaves font version unknown without font metadata', async () => {
    await seedCandidate();
    await normalize();
    const [version] = await readCollection<Record<string, unknown>>('versions');
    expect(version.repositoryCommit).toBe(COMMIT);
    expect(version.version).toBeNull();
  });

  it('does not create placeholder font files without font metadata', async () => {
    await seedCandidate();
    await normalize();
    const files = await readCollection<unknown>('files');
    expect(files).toHaveLength(0);
  });

  it('prunes stale versions and rules after version key changes', async () => {
    await seedCandidate();
    await writeJson(join(temp, 'versions', 'ver_stale.json'), {
      id: 'ver_stale',
      fontFamilyId: 'fam_test',
      version: null,
      sourceType: 'official_repository',
      verificationStatus: 'needs_review',
      evidenceIds: [],
      createdAt: '2026-12-03T00:00:00.000Z',
    });
    await writeJson(join(temp, 'usage-rules', 'rule_stale.json'), {
      id: 'rule_stale',
      fontVersionId: 'ver_stale',
      licenseId: 'lic_test',
      dimension: 'print',
      status: 'unknown',
      conditions: [],
      evidenceIds: [],
      ruleVersion: 'unknown-v1',
      reviewedAt: null,
    });
    await normalize();
    const versions = await readCollection<{ id: string }>('versions');
    const rules = await readCollection<{ id: string }>('usage-rules');
    expect(versions.some((item) => item.id === 'ver_stale')).toBe(false);
    expect(rules.some((item) => item.id === 'rule_stale')).toBe(false);
  });

  it('points the license record at the SPDX definition, not the family license file', async () => {
    await seedCandidate();
    await normalize();
    const [license] = await readCollection<Record<string, unknown>>('licenses');
    expect(license.spdxId).toBe('OFL-1.1');
    expect(license.officialUrl).toBe('https://spdx.org/licenses/OFL-1.1.html');
    expect(license.textHash).toBeNull();
  });

  it('derives family tags from candidate metadata', async () => {
    await seedCandidate({ tags: ['cjk', 'sans-serif'] });
    await normalize();
    const [family] = await readCollection<Record<string, unknown>>('families');
    expect(family.tags).toEqual(['cjk', 'sans-serif']);
  });

  it('discover writes repositoryCommit instead of overloading version', async () => {
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'gf-test',
        name: 'Test Sans',
        type: 'official_repository',
        repositoryUrl: 'https://github.com/google/fonts',
        // 非 ofl/ 路径不触发上游 tree scan，测试不依赖外网。
        repoPath: 'LICENSE.txt',
        pinnedCommit: COMMIT,
        licenseUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/testsans/OFL.txt`,
        expectedLicense: 'OFL-1.1',
        tags: ['sans-serif'],
      },
    ]);
    await discover();
    const [candidate] = await readJsonArray<Record<string, unknown>>(
      join(temp, 'imports', 'candidates.json'),
    );
    expect(candidate.repositoryCommit).toBe(COMMIT);
    expect(candidate.version).toBeNull();
    expect(candidate.tags).toEqual(['sans-serif']);
  });

  it('discover carries the declared font version from the source', async () => {
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'adobe-test',
        name: 'Test Sans',
        type: 'official_repository',
        repositoryUrl: 'https://github.com/adobe-fonts/test',
        repoPath: 'LICENSE.txt',
        pinnedCommit: COMMIT,
        licenseUrl: `https://raw.githubusercontent.com/adobe-fonts/test/${COMMIT}/LICENSE.txt`,
        expectedLicense: 'OFL-1.1',
        version: '2.001',
        tags: [],
      },
    ]);
    await discover();
    const [candidate] = await readJsonArray<Record<string, unknown>>(
      join(temp, 'imports', 'candidates.json'),
    );
    expect(candidate.version).toBe('2.001');
  });

  it('builds independent version-scoped records for two versions of one family (L3)', async () => {
    const oldCommit = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_v2',
        sourceId: 'adobe-test-2.005',
        name: 'Test Sans',
        licenseUrl: `https://raw.githubusercontent.com/adobe-fonts/test/${COMMIT}/LICENSE.txt`,
        version: '2.005',
        repositoryCommit: COMMIT,
        expectedLicense: 'OFL-1.1',
        tags: [],
        discoveredAt: '2026-12-03T00:00:00.000Z',
        evidenceIds: [`ev_${sha256('OFL v2.005 text').slice(0, 24)}`],
      },
      {
        id: 'cand_v1',
        sourceId: 'adobe-test-2.001',
        name: 'Test Sans',
        licenseUrl: `https://raw.githubusercontent.com/adobe-fonts/test/${oldCommit}/LICENSE.txt`,
        version: '2.001',
        repositoryCommit: oldCommit,
        expectedLicense: 'OFL-1.1',
        tags: [],
        discoveredAt: '2026-12-03T00:00:00.000Z',
        evidenceIds: [`ev_${sha256('OFL v2.001 text').slice(0, 24)}`],
      },
    ]);
    for (const [text, sourceId] of [
      ['OFL v2.005 text', 'adobe-test-2.005'],
      ['OFL v2.001 text', 'adobe-test-2.001'],
    ] as const) {
      await writeJson(join(temp, 'evidence', `ev_${sha256(text).slice(0, 24)}.json`), {
        id: `ev_${sha256(text).slice(0, 24)}`,
        sourceId,
        sourceType: 'license_file',
        sourceUrl: `https://example.com/${sourceId}/LICENSE.txt`,
        contentHash: sha256(text),
        retrievedAt: '2026-12-03T00:00:00.000Z',
        verifiedAt: null,
        verificationStatus: 'community_submitted',
        textStorage: 'external_only',
        rights: 'third-party-original',
      });
    }
    await normalize();

    const families = await readCollection<{ id: string; name: string }>('families');
    expect(families).toHaveLength(1);
    const versions = await readCollection<{
      id: string;
      version: string | null;
      repositoryCommit: string | null;
      evidenceIds: string[];
    }>('versions');
    expect(versions).toHaveLength(2);
    const byVersion = new Map(versions.map((item) => [item.version, item]));
    expect(byVersion.get('2.005')?.repositoryCommit).toBe(COMMIT);
    expect(byVersion.get('2.001')?.repositoryCommit).toBe(oldCommit);
    // 版本级绑定：每个版本绑定自己的 evidence，不共享
    expect(byVersion.get('2.005')?.evidenceIds).toEqual([`ev_${sha256('OFL v2.005 text').slice(0, 24)}`]);
    expect(byVersion.get('2.001')?.evidenceIds).toEqual([`ev_${sha256('OFL v2.001 text').slice(0, 24)}`]);
    // 每个版本独立 11 条 usage rules
    const rules = await readCollection<{ fontVersionId: string; dimension: string }>('usage-rules');
    expect(rules).toHaveLength(22);
    for (const version of versions) {
      expect(rules.filter((rule) => rule.fontVersionId === version.id)).toHaveLength(11);
    }
  });

  it('does not change evidence identity when linked to entities', async () => {
    await seedCandidate();
    await normalize();
    const [version] = await readCollection<{ id: string; evidenceIds: string[] }>('versions');
    const [license] = await readCollection<{ id: string }>('licenses');
    const [evidence] = await readCollection<Record<string, unknown>>('evidence');
    expect(evidence.id).toBe(version.evidenceIds[0]);
    expect(evidence.licenseIds).toContain(license.id);
    expect(evidence.fontVersionIds).toContain(version.id);
  });

  it('generates the full OFL template for a verified OFL candidate', async () => {
    await seedCandidate();
    await normalize();
    const rules = await readCollection<Record<string, unknown>>('usage-rules');
    expect(rules).toHaveLength(11);
    const byDimension = new Map(rules.map((r) => [r.dimension, r]));
    expect(byDimension.get('standalone_resale')).toMatchObject({ status: 'restricted', ruleVersion: 'ofl-v1' });
    expect(byDimension.get('commercial_website')).toMatchObject({ status: 'allowed' });
    expect(byDimension.get('redistribution')).toMatchObject({ status: 'conditional' });
    for (const rule of rules) {
      expect((rule.conditions as string[]).length).toBeGreaterThan(0);
      expect(rule.evidenceIds).toHaveLength(1);
    }
  });

  it('falls back to unknown rules when a candidate has no evidence', async () => {
    await seedCandidate();
    // 移除 evidence 关联，模拟抓取失败
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      JSON.parse(await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'))[0],
    ]);
    const candidates = JSON.parse(await readFile(join(temp, 'imports', 'candidates.json'), 'utf8')) as Array<Record<string, unknown>>;
    delete candidates[0].evidenceIds;
    await writeJson(join(temp, 'imports', 'candidates.json'), candidates);
    // 删除 evidence 目录
    await rm(join(temp, 'evidence'), { recursive: true, force: true });
    await normalize();
    const rules = await readCollection<Record<string, unknown>>('usage-rules');
    expect(rules).toHaveLength(11);
    for (const rule of rules) {
      expect(rule.status).toBe('unknown');
      expect(rule.ruleVersion).toBe('unknown-v1');
      expect(rule.evidenceIds).toHaveLength(0);
    }
  });

  it('marks conflicting status and records conflicts for divergent license hashes', async () => {
    await seedCandidate();
    const secondHash = sha256('a different OFL revision');
    await writeJson(join(temp, 'evidence', `ev_${secondHash.slice(0, 24)}.json`), {
      id: `ev_${secondHash.slice(0, 24)}`,
      sourceId: 'gf-test',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/old/OFL.txt',
      contentHash: secondHash,
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
    const candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<{ evidenceIds?: string[]; conflict?: Record<string, string> }>;
    candidates[0].evidenceIds = [
      `ev_${sha256(LICENSE_TEXT).slice(0, 24)}`,
      `ev_${secondHash.slice(0, 24)}`,
    ];
    candidates[0].conflict = {
      type: 'license_revision',
      materiality: 'substantive',
      note: 'OFL copyright line changed between revisions.',
    };
    await writeJson(join(temp, 'imports', 'candidates.json'), candidates);
    await normalize();
    const [version] = await readCollection<Record<string, unknown>>('versions');
    expect(version.verificationStatus).toBe('conflicting');
    expect(version.conflict).toEqual({
      type: 'license_revision',
      materiality: 'substantive',
      note: 'OFL copyright line changed between revisions.',
    });
    const conflicts = JSON.parse(
      await readFile(join(temp, 'changes', 'conflicts.json'), 'utf8'),
    ) as Array<{ sourceId: string; type: string; note: string; evidenceIds: string[]; hashes: string[] }>;
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      sourceId: 'gf-test',
      type: 'license_revision',
      note: 'OFL copyright line changed between revisions.',
    });
    expect(conflicts[0].hashes).toHaveLength(2);
    expect(conflicts[0].evidenceIds).toHaveLength(2);
    // 冲突时不套 OFL 模板：规则进入 conflicting 一等状态，conditions 说明差异与来源。
    const rules = await readCollection<Record<string, unknown>>('usage-rules');
    for (const rule of rules) {
      expect(rule.status).toBe('conflicting');
      expect(rule.ruleVersion).toBe('conflict-v1');
      expect((rule.evidenceIds as string[]).length).toBeGreaterThanOrEqual(2);
      const conditions = rule.conditions as string[];
      expect(conditions[0]).toBe('Conflict type: license_revision.');
      expect(conditions.some((line) => line.includes('Pinned repository commit'))).toBe(true);
      expect(conditions.filter((line) => line.startsWith('Evidence:'))).toHaveLength(2);
    }
  });

  it('keeps attribution-only license revisions traceable without marking them conflicting', async () => {
    await seedCandidate();
    const secondHash = sha256('same OFL body with updated copyright attribution');
    await writeJson(join(temp, 'evidence', `ev_${secondHash.slice(0, 24)}.json`), {
      id: `ev_${secondHash.slice(0, 24)}`,
      sourceId: 'gf-test',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/old/OFL.txt',
      contentHash: secondHash,
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
    const candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<{ evidenceIds?: string[]; conflict?: Record<string, string> }>;
    candidates[0].evidenceIds = [
      `ev_${sha256(LICENSE_TEXT).slice(0, 24)}`,
      `ev_${secondHash.slice(0, 24)}`,
    ];
    candidates[0].conflict = {
      type: 'license_revision',
      materiality: 'non_substantive',
      note: 'Copyright attribution updated; ofl body unchanged.',
    };
    await writeJson(join(temp, 'imports', 'candidates.json'), candidates);
    await normalize();

    const [version] = await readCollection<Record<string, unknown>>('versions');
    expect(version.verificationStatus).toBe('needs_review');
    expect(version.conflict).toBeUndefined();
    expect(version.evidenceIds).toHaveLength(2);
    const conflicts = JSON.parse(
      await readFile(join(temp, 'changes', 'conflicts.json'), 'utf8'),
    ) as unknown[];
    expect(conflicts).toEqual([]);
    const rules = await readCollection<Record<string, unknown>>('usage-rules');
    expect(rules).toHaveLength(11);
    for (const rule of rules) {
      expect(rule.status).not.toBe('conflicting');
      expect(rule.ruleVersion).toBe('ofl-v1');
      expect(rule.evidenceIds).toHaveLength(2);
      expect((rule.conditions as string[]).join(' ')).not.toContain('Conflict type:');
    }
  });

  it('computes D1 traceability and D2 version-binding metrics into manifest (B7)', async () => {
    await seedCandidate();
    await normalize();
    await metrics();
    const manifest = JSON.parse(
      await readFile(join(temp, 'manifest.json'), 'utf8'),
    ) as { metrics?: { d1SourceTraceability: number; d2VersionBinding: number; d2bFileBinding: number } };
    expect(manifest.metrics).toBeDefined();
    expect(manifest.metrics!.d1SourceTraceability).toBe(1);
    expect(manifest.metrics!.d2VersionBinding).toBe(1);
    // 没有 FontFile 记录时，deep 版本的文件级绑定为 0。
    expect(manifest.metrics!.d2bFileBinding).toBe(0);
    // 重跑 metrics：数值不变时 manifest 不变（可复现）
    const before = await readFile(join(temp, 'manifest.json'), 'utf8');
    await metrics();
    expect(await readFile(join(temp, 'manifest.json'), 'utf8')).toBe(before);
  });

  it('computes D9 drift resolution median from drift events and keeps it stable', async () => {
    await seedCandidate();
    await normalize();
    await writeJson(join(temp, 'changes', 'drift-events.json'), [
      {
        sourceId: 'gf-test',
        kind: 'license_hash',
        firstDetectedAt: '2026-12-01T00:00:00.000Z',
        lastSeenAt: '2026-12-01T00:00:00.000Z',
        resolvedAt: '2026-12-03T00:00:00.000Z',
      },
      {
        sourceId: 'gf-test',
        kind: 'commit',
        firstDetectedAt: '2026-12-01T00:00:00.000Z',
        lastSeenAt: '2026-12-02T00:00:00.000Z',
        resolvedAt: '2026-12-05T00:00:00.000Z',
      },
      {
        sourceId: 'gf-test',
        kind: 'commit',
        firstDetectedAt: '2026-12-06T00:00:00.000Z',
        lastSeenAt: '2026-12-06T00:00:00.000Z',
        resolvedAt: null,
      },
    ]);
    await metrics();
    const manifest = JSON.parse(
      await readFile(join(temp, 'manifest.json'), 'utf8'),
    ) as {
      metrics: {
        d9DriftResolutionDays: number | null;
        d9ResolvedDriftEvents: number;
        d9OpenDriftEvents: number;
      };
    };
    expect(manifest.metrics.d9DriftResolutionDays).toBe(3);
    expect(manifest.metrics.d9ResolvedDriftEvents).toBe(2);
    expect(manifest.metrics.d9OpenDriftEvents).toBe(1);
    // 重跑 metrics：事件未变时 manifest 不变。
    const before = await readFile(join(temp, 'manifest.json'), 'utf8');
    await metrics();
    expect(await readFile(join(temp, 'manifest.json'), 'utf8')).toBe(before);
  });

  it('raises D2b when a deep version has a FontFile record', async () => {    await seedCandidate();
    await normalize();
    const [version] = await readCollection<{ id: string }>('versions');
    await writeJson(join(temp, 'files', 'file_test.json'), {
      id: 'file_test',
      fontVersionId: version.id,
      filename: 'TestSans-Regular.ttf',
      format: 'ttf',
      sourceUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/testsans/TestSans-Regular.ttf`,
      sha256: sha256('binary'),
      fileSize: 6,
    });
    await metrics();
    const manifest = JSON.parse(
      await readFile(join(temp, 'manifest.json'), 'utf8'),
    ) as { metrics?: { d2bFileBinding: number } };
    expect(manifest.metrics!.d2bFileBinding).toBe(1);
  });

  it('marks untraceable evidence and lowers D1', async () => {
    await seedCandidate();
    await normalize();
    // 一条 evidence 的 sourceUrl 为空 → 不可追溯
    const evFile = join(temp, 'evidence', `ev_${sha256(LICENSE_TEXT).slice(0, 24)}.json`);
    const evidence = JSON.parse(await readFile(evFile, 'utf8')) as Record<string, unknown>;
    delete evidence.sourceUrl;
    await writeJson(evFile, evidence);
    await metrics();
    const manifest = JSON.parse(
      await readFile(join(temp, 'manifest.json'), 'utf8'),
    ) as { metrics: { d1SourceTraceability: number } };
    expect(manifest.metrics.d1SourceTraceability).toBe(0);
  });

  it('produces identical output across repeated normalize runs', async () => {    await seedCandidate();
    await normalize();
    const snapshot = async (): Promise<string> => {
      const parts: string[] = [];
      for (const dir of ['families', 'versions', 'licenses', 'usage-rules', 'changes', 'manifest.json']) {
        const target = join(temp, dir);
        try {
          const stat = await (await import('node:fs/promises')).stat(target);
          if (stat.isDirectory()) {
            for (const file of (await readdir(target)).sort()) {
              parts.push(`${dir}/${file}: ${await readFile(join(target, file), 'utf8')}`);
            }
          } else {
            parts.push(`${dir}: ${await readFile(target, 'utf8')}`);
          }
        } catch {
          parts.push(`${dir}: <missing>`);
        }
      }
      return parts.join('\n');
    };
    const first = await snapshot();
    await normalize();
    expect(await snapshot()).toBe(first);
  });

  it('discover keeps discoveredAt stable across repeated runs', async () => {
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'gf-test',
        name: 'Test Sans',
        type: 'official_repository',
        repositoryUrl: 'https://github.com/google/fonts',
        repoPath: 'LICENSE.txt',
        pinnedCommit: COMMIT,
        licenseUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/testsans/OFL.txt`,
        expectedLicense: 'OFL-1.1',
        tags: [],
      },
    ]);
    await discover();
    const first = await readFile(join(temp, 'imports', 'candidates.json'), 'utf8');
    await discover();
    expect(await readFile(join(temp, 'imports', 'candidates.json'), 'utf8')).toBe(first);
  });

  it('shares identical evidence across sources without losing source attribution', async () => {
    // SC/TC 场景：同一份 OFL 文本、不同 sourceId，fetch 按 hash 去重。
    const hash = sha256('identical OFL');
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_a', sourceId: 'gf-a', name: 'Noto Sans SC',
        licenseUrl: 'https://example.com/a/OFL.txt', version: null, repositoryCommit: COMMIT,
        expectedLicense: 'OFL-1.1', discoveredAt: '2026-12-03T00:00:00.000Z',
        evidenceIds: [`ev_${hash.slice(0, 24)}`],
      },
      {
        id: 'cand_b', sourceId: 'gf-b', name: 'Noto Sans TC',
        licenseUrl: 'https://example.com/b/OFL.txt', version: null, repositoryCommit: COMMIT,
        expectedLicense: 'OFL-1.1', discoveredAt: '2026-12-03T00:00:00.000Z',
        evidenceIds: [`ev_${hash.slice(0, 24)}`],
      },
    ]);
    await writeJson(join(temp, 'evidence', `ev_${hash.slice(0, 24)}.json`), {
      id: `ev_${hash.slice(0, 24)}`,
      sourceId: 'gf-a',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/a/OFL.txt',
      contentHash: hash,
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
    await normalize();
    const versions = await readCollection<{ id: string; evidenceIds: string[] }>('versions');
    expect(versions).toHaveLength(2);
    for (const version of versions) expect(version.evidenceIds).toHaveLength(1);
  });

  it('prunes stale generated review events during normalize while keeping recorded outcomes', async () => {
    await seedCandidate();
    await normalize();
    const families = await readCollection<{ id: string }>('families');
    const versions = await readCollection<{ id: string; evidenceIds: string[] }>('versions');
    const reviewDir = join(temp, 'history', 'reviews');
    const stale = {
      id: `rev_${'a'.repeat(16)}`,
      familyId: families[0].id,
      versionId: 'ver_removed',
      date: '2026-01-01T00:00:00.000Z',
      source: 'upstream',
      kind: 'version_record',
      summary: 'Upstream version v0.0 recorded',
      status: 'accepted',
      evidenceIds: [versions[0].evidenceIds[0]],
      issueUrl: null,
      pullRequestUrl: null,
      reviewer: null,
      reason: null,
      origin: 'generated',
    };
    const recorded = {
      id: `rev_${'b'.repeat(16)}`,
      familyId: families[0].id,
      versionId: versions[0].id,
      date: '2026-01-02T00:00:00.000Z',
      source: 'community',
      kind: 'correction',
      summary: 'Community correction #9 rejected',
      status: 'rejected',
      evidenceIds: [],
      issueUrl: 'https://github.com/yyxiong/fontledger/issues/9',
      pullRequestUrl: null,
      reviewer: null,
      reason: 'not reproducible',
      origin: 'recorded',
    };
    await writeJson(join(reviewDir, `${stale.id}.json`), stale);
    await writeJson(join(reviewDir, `${recorded.id}.json`), recorded);
    const malformedPath = join(reviewDir, 'rev_broken.json');
    await writeFile(malformedPath, '{not json', 'utf8');

    await normalize();
    const names = (await readdir(reviewDir)).sort();
    expect(names).not.toContain(`${stale.id}.json`);
    expect(names).toContain(`${recorded.id}.json`);
    expect(names).toContain('rev_broken.json');

    await rm(malformedPath, { force: true });
    const historyErrors = (await validate()).errors.filter((error) =>
      error.includes('history/reviews'),
    );
    expect(historyErrors).toEqual([]);
  });
});

describe('A4 validate gates', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-gate-'));
    setDataDir(temp);
    await writeJson(join(temp, 'manifest.json'), {
      schemaVersion: '1.0',
      pipelineVersion: '0.1.0',
      lastCleanedAt: null,
      sourcesPinned: 0,
      records: {},
    });
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'src-g',
        name: 'Gate Sans',
        type: 'official_repository',
        licenseUrl: 'https://example.com/OFL.txt',
        tags: [],
      },
    ]);
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_g',
        sourceId: 'src-g',
        name: 'Gate Sans',
        licenseUrl: 'https://example.com/OFL.txt',
        version: null,
        repositoryCommit: COMMIT,
        expectedLicense: 'OFL-1.1',
        tags: [],
        discoveredAt: '2026-12-03T00:00:00.000Z',
        evidenceIds: ['ev_g1'],
      },
    ]);
    await writeJson(join(temp, 'evidence', 'ev_g1.json'), {
      id: 'ev_g1',
      sourceId: 'src-g',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/OFL.txt',
      contentHash: sha256('gate'),
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
    await normalize();
    await metrics();
  });

  afterEach(async () => {
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  async function seedLicense(overrides: Record<string, unknown>): Promise<void> {
    const files = await readdir(join(temp, 'licenses'));
    const license = JSON.parse(
      await readFile(join(temp, 'licenses', files[0]), 'utf8'),
    ) as Record<string, unknown>;
    await writeJson(join(temp, 'licenses', files[0]), { ...license, ...overrides });
  }

  async function patchRule(patch: (rule: Record<string, unknown>) => void): Promise<void> {
    const files = await readdir(join(temp, 'usage-rules'));
    const first = files[0];
    const rule = JSON.parse(
      await readFile(join(temp, 'usage-rules', first), 'utf8'),
    ) as Record<string, unknown>;
    patch(rule);
    await writeJson(join(temp, 'usage-rules', first), rule);
  }

  it('accepts a well-formed dataset', async () => {
    const result = await validate();
    expect(result.ok).toBe(true);
  });

  it('rejects a license without spdxId and licenseRef', async () => {
    await seedLicense({ spdxId: null, licenseRef: undefined });
    const result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('license');
  });

  it('rejects an SPDX license whose officialUrl is not the SPDX definition', async () => {
    await seedLicense({ officialUrl: 'https://example.com/family-file.txt' });
    const result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('spdx.org/licenses');
  });

  it('rejects a conflicting rule with fewer than two evidence records', async () => {
    await patchRule((rule) => {
      rule.status = 'conflicting';
      rule.evidenceIds = ['ev_g1'];
    });
    const result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('conflicting');
  });

  it('rejects a conflicting rule whose evidence shares the same content hash', async () => {
    await writeJson(join(temp, 'evidence', 'ev_g2.json'), {
      id: 'ev_g2',
      sourceId: 'src-g',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/duplicate/OFL.txt',
      contentHash: sha256('gate'),
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
    await patchRule((rule) => {
      rule.status = 'conflicting';
      rule.evidenceIds = ['ev_g1', 'ev_g2'];
      rule.conditions = ['Conflict type: license_revision.'];
      rule.reviewedAt = null;
    });
    const result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('distinct content hashes');
  });

  it('rejects a conflicting version without curated conflict metadata', async () => {
    const files = await readdir(join(temp, 'versions'));
    const path = join(temp, 'versions', files[0]);
    const version = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    await writeJson(path, { ...version, verificationStatus: 'conflicting' });
    const result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('curated conflict metadata');
  });

  it('rejects conflicting versions carrying non_substantive conflict metadata', async () => {
    const files = await readdir(join(temp, 'versions'));
    const path = join(temp, 'versions', files[0]);
    const version = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    await writeJson(path, {
      ...version,
      verificationStatus: 'conflicting',
      conflict: {
        type: 'license_revision',
        materiality: 'non_substantive',
        note: 'Attribution only.',
      },
    });
    const result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('substantive conflict metadata');
  });

  it('rejects non_substantive materiality outside license_revision', async () => {
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'src-g',
        name: 'Gate Sans',
        type: 'official_repository',
        licenseUrl: 'https://example.com/OFL.txt',
        licenseHistory: ['https://example.com/old/OFL.txt'],
        conflict: {
          type: 'source_mismatch',
          materiality: 'non_substantive',
          note: 'Wrong materiality.',
        },
        tags: [],
      },
    ]);
    const result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('non_substantive materiality is only allowed for license_revision');
  });

  it('rejects non_substantive revisions without declared licenseHistory', async () => {
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'src-g',
        name: 'Gate Sans',
        type: 'official_repository',
        licenseUrl: 'https://example.com/OFL.txt',
        conflict: {
          type: 'license_revision',
          materiality: 'non_substantive',
          note: 'Attribution only.',
        },
        tags: [],
      },
    ]);
    const result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('non_substantive license_revision requires licenseHistory');
  });

  it('rejects restricted rules without evidence', async () => {
    await patchRule((rule) => {
      rule.status = 'restricted';
      rule.evidenceIds = [];
    });
    const result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('restricted');
  });

  it('rejects invalid sources.json records', async () => {
    await writeJson(join(temp, 'sources.json'), [
      { id: 'src-g', name: 'Gate Sans', type: 'official_repository' },
    ]);
    const result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('sources.json: schema error');
  });

  it('rejects changes rows with unknown sources or invalid schema', async () => {
    await writeJson(join(temp, 'changes', 'pending.json'), [
      {
        sourceId: 'missing-src',
        pinned: null,
        latest: null,
        needsPin: true,
        detectedAt: '2026-12-14T00:00:00.000Z',
        url: '',
      },
    ]);
    const result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('unknown sourceId missing-src');
  });

  it('rejects changes/conflicts with unknown references', async () => {
    await writeJson(join(temp, 'changes', 'conflicts.json'), [
      {
        sourceId: 'src-g',
        versionId: 'ver_missing',
        familyId: 'fam_missing',
        familyName: 'Missing',
        type: 'source_mismatch',
        note: 'Conflict note.',
        evidenceIds: ['ev_missing'],
        hashes: [sha256('gate')],
      },
    ]);
    const result = await validate();
    expect(result.ok).toBe(false);
    const output = result.errors.join('\n');
    expect(output).toContain('unknown versionId ver_missing');
    expect(output).toContain('unknown familyId fam_missing');
    expect(output).toContain('missing evidence ev_missing');
  });

  it('validates history monitor snapshots and rejects filename/date mismatches', async () => {
    const snapshot = {
      date: '2026-12-14',
      generatedAt: '2026-12-14T00:00:00.000Z',
      sourcesChecked: 0,
      pendingSources: 0,
      licenseChanges: 0,
      unavailableLinks: 0,
      newReleases: 0,
      openDriftEvents: 0,
      resolvedDriftEvents: 0,
      emptyKnownHashes: 0,
      transientFailures: 0,
    };
    await writeJson(join(temp, 'history', 'monitor', '2026-12-14.json'), snapshot);
    let result = await validate();
    expect(result.ok).toBe(true);
    await writeJson(join(temp, 'history', 'monitor', '2026-12-15.json'), snapshot);
    result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('filename does not match snapshot date 2026-12-14');
  });

  it('rejects manifest metrics that are stale or missing', async () => {
    const manifest = JSON.parse(
      await readFile(join(temp, 'manifest.json'), 'utf8'),
    ) as { metrics?: { d2VersionBinding: number } };
    manifest.metrics!.d2VersionBinding = 0.5;
    await writeJson(join(temp, 'manifest.json'), manifest);
    let result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('metrics are stale (run npm run metrics)');

    delete manifest.metrics;
    await writeJson(join(temp, 'manifest.json'), manifest);
    result = await validate();
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('metrics missing (run npm run metrics)');
  });
});
