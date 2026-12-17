import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { coverageReport, triage, validate } from './commands.js';
import { getDataDir, setDataDir, writeJson } from './util.js';

const COMMIT = '9710da1eacb3be272583c3224dcb70f9da6eadbb';
const OLD_COMMIT = 'a'.repeat(40);
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function candidate(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `cand_${name}`,
    sourceId: 'tree-scan',
    name,
    licenseUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/${name}/OFL.txt`,
    repositoryUrl: 'https://github.com/google/fonts',
    version: null,
    repositoryCommit: COMMIT,
    expectedLicense: 'OFL-1.1',
    tags: ['google/fonts', 'discovered'],
    status: 'queued',
    discoveredAt: '2026-12-03T00:00:00.000Z',
    ...overrides,
  };
}

function family(
  id: string,
  name: string,
  tier: 'deep' | 'catalog' | undefined,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    name,
    normalizedName: name.toLowerCase(),
    ...(tier ? { tier } : {}),
    aliases: [],
    tags: [],
    rights: 'own-cc0',
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    ...overrides,
  };
}

describe('triage report and decisions', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-triage-'));
    setDataDir(temp);
    await writeJson(
      join(temp, 'families', 'fam_inter.json'),
      family('fam_inter', 'Inter', 'deep', { aliases: ['Inter Variable'], tags: ['ui'] }),
    );
    await writeJson(join(temp, 'catalog', 'families.json'), [
      family('fam_abeezee', 'ABeeZee', 'catalog', { tags: ['latin'] }),
    ]);
    await writeJson(join(temp, 'imports', 'gf-metadata.json'), {
      source: 'https://fonts.google.com/metadata/fonts',
      fetchedAt: '2026-12-03T00:00:00.000Z',
      families: {
        inter: {
          name: 'Inter',
          officialUrl: 'https://fonts.google.com/specimen/Inter',
          tags: ['ui'],
        },
        abeezee: {
          name: 'ABeeZee',
          officialUrl: 'https://fonts.google.com/specimen/ABeeZee',
          tags: ['latin'],
        },
        notosanssc: {
          name: 'Noto Sans SC',
          officialUrl: 'https://fonts.google.com/noto/specimen/Noto+Sans+SC',
          tags: ['cjk'],
        },
      },
      unmatched: [],
    });
    await writeJson(join(temp, 'imports', 'discover-cache.json'), {
      commit: COMMIT,
      etag: null,
      paths: [],
      scannedAt: '2026-12-03T00:00:00.000Z',
    });
    await writeJson(join(temp, 'discovery.json'), {
      schemaVersion: 1,
      recipes: [
        {
          id: 'tree-scan',
          name: 'Google Fonts OFL tree',
          adapter: 'github-tree',
          repositoryUrl: 'https://github.com/google/fonts',
          pinnedCommit: COMMIT,
          include: ['^ofl/[^/]+/OFL\\.txt$'],
          licenseFiles: ['OFL.txt'],
          expectedLicense: 'OFL-1.1',
        },
      ],
    });
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'gf-extra',
        name: 'Extra',
        type: 'official_repository',
        repositoryUrl: 'https://github.com/google/fonts',
        pinnedCommit: COMMIT,
        licenseUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/extra/OFL.txt`,
        expectedLicense: 'OFL-1.1',
      },
    ]);
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      candidate('inter'),
      candidate('abeezee'),
      candidate('gonefont'),
      candidate('notosanssc', {
        id: 'cand_stale',
        repositoryCommit: OLD_COMMIT,
        licenseUrl: `https://raw.githubusercontent.com/google/fonts/${OLD_COMMIT}/ofl/notosanssc/OFL.txt`,
      }),
      candidate('dupfont', { id: 'cand_dup_a' }),
      candidate('Dup Font', {
        id: 'cand_dup_b',
        licenseUrl: `https://raw.githubusercontent.com/google/fonts/${COMMIT}/ofl/dupfont/OFL.txt`,
      }),
      candidate('urlmismatch', {
        id: 'cand_url',
        name: 'notosanssc',
        licenseUrl: `https://raw.githubusercontent.com/google/fonts/${OLD_COMMIT}/ofl/notosanssc/OFL.txt`,
      }),
      candidate('sourcepin', {
        id: 'cand_source_stale',
        sourceId: 'gf-extra',
        repositoryCommit: OLD_COMMIT,
        licenseUrl: `https://raw.githubusercontent.com/google/fonts/${OLD_COMMIT}/ofl/sourcepin/OFL.txt`,
      }),
      candidate('confirmed', { id: 'cand_confirmed', status: 'confirmed' }),
    ]);
  });

  afterEach(async () => {
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  it('classifies queued candidates deterministically with sorted output', async () => {
    const report = await triage();
    expect(report.summary).toEqual({
      queued: 8,
      alreadyDeep: 1,
      notInGfMetadata: 4,
      duplicateName: 5,
      stalePin: 3,
      matchedGfMetadata: 4,
      unclassified: 0,
      metadataIndexAvailable: true,
    });
    expect(report.candidates.map((item) => item.candidateId)).toEqual([
      'cand_abeezee',
      'cand_dup_a',
      'cand_dup_b',
      'cand_gonefont',
      'cand_inter',
      'cand_source_stale',
      'cand_stale',
      'cand_url',
    ]);
    const byId = new Map(report.candidates.map((item) => [item.candidateId, item]));
    expect(byId.get('cand_inter')).toMatchObject({
      metadataKey: 'inter',
      inGfMetadata: true,
      signals: ['already_deep'],
    });
    expect(byId.get('cand_abeezee')).toMatchObject({
      inGfMetadata: true,
      signals: ['duplicate_name'],
    });
    expect(byId.get('cand_gonefont')).toMatchObject({
      inGfMetadata: false,
      signals: ['not_in_gf_metadata'],
    });
    expect(byId.get('cand_stale')).toMatchObject({
      inGfMetadata: true,
      signals: ['duplicate_name', 'stale_pin'],
    });
    expect(byId.get('cand_url')).toMatchObject({
      inGfMetadata: true,
      signals: ['duplicate_name', 'stale_pin'],
    });
    expect(byId.get('cand_source_stale')).toMatchObject({
      inGfMetadata: false,
      signals: ['not_in_gf_metadata', 'stale_pin'],
    });
    expect(byId.get('cand_dup_a')).toMatchObject({
      metadataKey: 'dupfont',
      inGfMetadata: false,
      signals: ['not_in_gf_metadata', 'duplicate_name'],
    });
    expect(byId.get('cand_dup_b')).toMatchObject({
      metadataKey: 'dupfont',
      signals: ['not_in_gf_metadata', 'duplicate_name'],
    });

    const first = await readFile(join(temp, 'imports', 'triage-report.json'), 'utf8');
    const again = await triage();
    const second = await readFile(join(temp, 'imports', 'triage-report.json'), 'utf8');
    expect(second).toBe(first);
    expect(again).toEqual(report);
    expect(first.endsWith('\n')).toBe(true);
  });

  it('omits metadata-dependent signals when the metadata index is unavailable', async () => {
    await rm(join(temp, 'imports', 'gf-metadata.json'));
    const report = await triage();
    expect(report.summary.metadataIndexAvailable).toBe(false);
    expect(report.summary.notInGfMetadata).toBe(0);
    expect(report.summary.matchedGfMetadata).toBe(0);
    expect(report.summary.unclassified).toBe(1);
    expect(report.candidates.every((item) => item.inGfMetadata === null)).toBe(true);
    expect(
      report.candidates.every((item) => !item.signals.includes('not_in_gf_metadata')),
    ).toBe(true);
  });

  it('applies explicit decisions only to queued candidates and preserves audit', async () => {
    const decisionsPath = join(temp, 'imports', 'triage-decisions.json');
    await writeJson(decisionsPath, {
      schemaVersion: 1,
      decisions: [
        { candidateId: 'cand_inter', action: 'dismiss', reason: 'already_deep' },
        {
          candidateId: 'cand_gonefont',
          action: 'dismiss',
          reason: 'not_in_gf_metadata',
          note: 'not present in current Google Fonts metadata',
        },
      ],
    });
    await triage({ apply: decisionsPath });
    const candidates = JSON.parse(
      await readFile(join(temp, 'imports', 'candidates.json'), 'utf8'),
    ) as Array<{ id: string; status?: string }>;
    expect(candidates.find((item) => item.id === 'cand_inter')?.status).toBe('dismissed');
    expect(candidates.find((item) => item.id === 'cand_gonefont')?.status).toBe('dismissed');
    expect(candidates.find((item) => item.id === 'cand_abeezee')?.status).toBe('queued');
    expect(candidates.find((item) => item.id === 'cand_confirmed')?.status).toBe('confirmed');

    const report = JSON.parse(
      await readFile(join(temp, 'imports', 'triage-report.json'), 'utf8'),
    ) as { summary: { queued: number } };
    expect(report.summary.queued).toBe(8);
  });

  it('rejects invalid decisions before mutating any candidate', async () => {
    const path = join(temp, 'decisions.json');
    const before = await readFile(join(temp, 'imports', 'candidates.json'), 'utf8');

    await writeJson(path, {
      schemaVersion: 1,
      decisions: [
        { candidateId: 'cand_gonefont', action: 'dismiss', reason: 'not_in_gf_metadata' },
        { candidateId: 'cand_confirmed', action: 'dismiss', reason: 'already_deep' },
      ],
    });
    await expect(triage({ apply: path })).rejects.toThrow(/cand_confirmed.*not queued/);
    expect(await readFile(join(temp, 'imports', 'candidates.json'), 'utf8')).toBe(before);

    await writeJson(path, {
      schemaVersion: 1,
      decisions: [
        { candidateId: 'cand_missing', action: 'dismiss', reason: 'other' },
      ],
    });
    await expect(triage({ apply: path })).rejects.toThrow(/unknown candidate cand_missing/);

    await writeJson(path, {
      schemaVersion: 1,
      decisions: [
        { candidateId: 'cand_gonefont', action: 'dismiss', reason: 'not_in_gf_metadata' },
        { candidateId: 'cand_gonefont', action: 'dismiss', reason: 'not_in_gf_metadata' },
      ],
    });
    await expect(triage({ apply: path })).rejects.toThrow(/invalid triage decisions/);

    await writeJson(path, {
      schemaVersion: 1,
      decisions: [
        { candidateId: 'cand_gonefont', action: 'dismiss', reason: 'made_up' },
      ],
    });
    await expect(triage({ apply: path })).rejects.toThrow(/invalid triage decisions/);
    expect(await readFile(join(temp, 'imports', 'candidates.json'), 'utf8')).toBe(before);
  });

  it('validates applied decisions and report schema', async () => {
    await rm(join(temp, 'families'), { recursive: true, force: true });
    await rm(join(temp, 'catalog'), { recursive: true, force: true });
    await writeJson(join(temp, 'sources.json'), []);
    const decisionsPath = join(temp, 'imports', 'triage-decisions.json');
    await writeJson(decisionsPath, {
      schemaVersion: 1,
      decisions: [
        { candidateId: 'cand_gonefont', action: 'dismiss', reason: 'not_in_gf_metadata' },
      ],
    });
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      candidate('gonefont', { status: 'dismissed' }),
    ]);
    await triage();
    const ok = await validate();
    expect(ok.ok).toBe(true);

    await writeFile(
      join(temp, 'imports', 'triage-report.json'),
      JSON.stringify({ schemaVersion: 1, summary: {}, candidates: [] }, null, 2),
    );
    const invalidReport = await validate();
    expect(invalidReport.ok).toBe(false);
    expect(invalidReport.errors.some((error) => error.includes('imports/triage-report.json'))).toBe(
      true,
    );

    await triage();
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      candidate('gonefont', { status: 'queued' }),
    ]);
    const notDismissed = await validate();
    expect(notDismissed.errors).toContain(
      'imports/triage-decisions.json: candidate cand_gonefont is not dismissed (status: queued)',
    );
  });
});

describe('coverage report', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-coverage-'));
    setDataDir(temp);
    await writeJson(
      join(temp, 'families', 'fam_alpha.json'),
      family('fam_alpha', 'Alpha', 'deep', { tags: ['latin', 'sans-serif'] }),
    );
    await writeJson(join(temp, 'catalog', 'families.json'), [
      family('fam_beta', 'Beta', 'catalog', { tags: ['latin'] }),
    ]);
    await writeJson(join(temp, 'versions', 'ver_a.json'), {
      id: 'ver_a',
      fontFamilyId: 'fam_alpha',
      version: null,
      repositoryCommit: COMMIT,
      sourceType: 'official_repository',
      verificationStatus: 'needs_review',
      evidenceIds: [],
      createdAt: '2026-12-03T00:00:00.000Z',
    });
    await writeJson(join(temp, 'catalog', 'versions.json'), [
      {
        id: 'ver_b',
        fontFamilyId: 'fam_beta',
        version: null,
        repositoryCommit: COMMIT,
        sourceType: 'official_repository',
        verificationStatus: 'needs_review',
        evidenceIds: [],
        createdAt: '2026-12-03T00:00:00.000Z',
      },
    ]);
    await writeJson(join(temp, 'files', 'file_1.json'), {
      id: 'file_1',
      fontVersionId: 'ver_a',
      filename: 'Alpha-A.woff2',
      format: 'woff2',
      fileSize: 10,
      sourceUrl: 'https://example.com/Alpha-A.woff2',
      sha256: HASH_A,
    });
    await writeJson(join(temp, 'files', 'file_2.json'), {
      id: 'file_2',
      fontVersionId: 'ver_a',
      filename: 'Alpha-B.woff2',
      format: 'woff2',
      fileSize: 10,
      sourceUrl: 'https://example.com/Alpha-B.woff2',
      sha256: HASH_A,
    });
    await writeJson(join(temp, 'files', 'file_3.json'), {
      id: 'file_3',
      fontVersionId: 'ver_b',
      filename: 'Beta.ttf',
      format: 'ttf',
      fileSize: 10,
      sourceUrl: 'https://example.com/Beta.ttf',
      sha256: null,
    });
    const licenseBase = {
      officialUrl: 'https://spdx.org/licenses/OFL-1.1.html',
      textHash: null,
      textStorage: 'external_only',
      rights: 'own-cc0',
    };
    await writeJson(join(temp, 'licenses', 'lic_ofl.json'), {
      id: 'lic_ofl',
      canonicalName: 'OFL-1.1',
      spdxId: 'OFL-1.1',
      category: 'open',
      redistributionPolicy: 'redistributable',
      ...licenseBase,
    });
    await writeJson(join(temp, 'licenses', 'lic_custom.json'), {
      id: 'lic_custom',
      canonicalName: 'Custom License',
      licenseRef: 'LicenseRef-Custom',
      category: 'custom',
      redistributionPolicy: 'unknown',
      ...licenseBase,
      officialUrl: undefined,
    });
    const rule = (
      id: string,
      versionId: string,
      status: string,
      dimension: string,
    ): Record<string, unknown> => ({
      id,
      fontVersionId: versionId,
      licenseId: 'lic_ofl',
      dimension,
      status,
      conditions: [],
      evidenceIds: [],
      ruleVersion: 'test-v1',
      reviewedAt: null,
    });
    await writeJson(join(temp, 'usage-rules', 'rule_1.json'), rule('rule_1', 'ver_a', 'allowed', 'print'));
    await writeJson(
      join(temp, 'usage-rules', 'rule_2.json'),
      rule('rule_2', 'ver_a', 'conditional', 'redistribution'),
    );
    await writeJson(join(temp, 'catalog', 'usage-rules.json'), [
      rule('rule_3', 'ver_b', 'conditional', 'redistribution'),
    ]);
    await writeJson(join(temp, 'evidence', 'ev_1.json'), {
      id: 'ev_1',
      sourceId: 'src_a',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/ofl.txt',
      contentHash: HASH_A,
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'official_verified',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
    await writeJson(join(temp, 'evidence', 'ev_2.json'), {
      id: 'ev_2',
      sourceId: 'src_b',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/ofl-copy.txt',
      contentHash: HASH_A,
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
    await writeJson(join(temp, 'sources.json'), [
      {
        id: 'src_a',
        name: 'Alpha',
        type: 'official_repository',
        repositoryUrl: 'https://github.com/Google/fonts',
        licenseUrl: 'https://example.com/ofl.txt',
      },
      {
        id: 'src_b',
        name: 'Paper',
        type: 'official_repository',
        repositoryUrl: 'https://github.com/paper-design/paper-mono',
        licenseUrl: 'https://example.com/license.txt',
      },
    ]);
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: 'cand_deep',
        sourceId: 'tree-scan',
        name: 'Alpha',
        licenseUrl: 'https://example.com/ofl.txt',
        status: 'confirmed',
        discoveredAt: '2026-12-03T00:00:00.000Z',
      },
      {
        id: 'cand_catalog',
        sourceId: 'tree-scan',
        name: 'Beta',
        licenseUrl: 'https://example.com/ofl-b.txt',
        tier: 'catalog',
        status: 'confirmed',
        discoveredAt: '2026-12-03T00:00:00.000Z',
      },
      {
        id: 'cand_queued',
        sourceId: 'tree-scan',
        name: 'Gamma',
        licenseUrl: 'https://example.com/ofl-c.txt',
        status: 'queued',
        discoveredAt: '2026-12-03T00:00:00.000Z',
      },
      {
        id: 'cand_dismissed',
        sourceId: 'tree-scan',
        name: 'Delta',
        licenseUrl: 'https://example.com/ofl-d.txt',
        status: 'dismissed',
        discoveredAt: '2026-12-03T00:00:00.000Z',
      },
    ]);
  });

  afterEach(async () => {
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  it('aggregates deterministic coverage counts across collections and imports', async () => {
    const report = await coverageReport();
    expect(report).toEqual({
      schemaVersion: 1,
      families: {
        total: 2,
        byTier: { catalog: 1, deep: 1 },
        byLicense: { 'OFL-1.1': 2 },
        byTag: { latin: 2, 'sans-serif': 1 },
      },
      versions: {
        total: 2,
        byTier: { catalog: 1, deep: 1 },
        byLicense: { 'OFL-1.1': 2 },
        withFiles: 2,
      },
      files: {
        total: 3,
        uniqueSha256: 1,
        missingSha256: 1,
        familiesWithFiles: 2,
        byFormat: { ttf: 1, woff2: 2 },
      },
      licenses: {
        total: 2,
        byCategory: { custom: 1, open: 1 },
        byRedistributionPolicy: { redistributable: 1, unknown: 1 },
      },
      sources: {
        total: 2,
        byType: { official_repository: 2 },
        byRepository: { 'google/fonts': 1, 'paper-design/paper-mono': 1 },
      },
      candidates: {
        total: 4,
        byStatus: { confirmed: 2, queued: 1, dismissed: 1 },
        byTier: { catalog: 1, deep: 3 },
      },
      evidence: {
        total: 2,
        uniqueContentHash: 1,
        bySourceType: { license_file: 2 },
        byVerificationStatus: { community_submitted: 1, official_verified: 1 },
      },
      rules: {
        total: 3,
        byStatus: { allowed: 1, conditional: 2 },
      },
    });

    const first = await readFile(join(temp, 'imports', 'coverage-report.json'), 'utf8');
    const again = await coverageReport();
    const second = await readFile(join(temp, 'imports', 'coverage-report.json'), 'utf8');
    expect(second).toBe(first);
    expect(again).toEqual(report);
    expect(first.endsWith('\n')).toBe(true);
  });
});
