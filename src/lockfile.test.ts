import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  driftLockfile,
  generateLockfile,
  LockfileInputError,
  lockfileCommand,
  scanProject,
} from './lockfile.js';
import { lockfileJsonSchema } from './lockfile-schema.js';
import { sha256 } from './util.js';

const { fontMetaByPath } = vi.hoisted(() => ({
  fontMetaByPath: new Map<
    string,
    { familyName?: string; fontRevision?: number | string; names?: Record<number, string> }
  >(),
}));

vi.mock('fontkit', () => ({
  default: {
    openSync: vi.fn((path: string) => {
      const meta = fontMetaByPath.get(resolve(path));
      if (!meta) throw new Error(`no fixture metadata for ${path}`);
      return {
        familyName: meta.familyName,
        fontRevision: meta.fontRevision,
        name: {
          getDebugName: (id: number) => meta.names?.[id] ?? null,
        },
      };
    }),
  },
}));

const FONT_BYTES = Buffer.from('ofl-sans-font-bytes');
const FONT_SHA = sha256(FONT_BYTES);
const EVIDENCE_HASH_A = 'a'.repeat(64);
const EVIDENCE_HASH_B = 'b'.repeat(64);
const TIMESTAMP = '2026-12-10T00:00:00.000Z';

type FixtureDataset = Record<string, unknown> & {
  families: Array<Record<string, unknown>>;
  versions: Array<Record<string, unknown>>;
  files: Array<Record<string, unknown>>;
  licenses: Array<Record<string, unknown>>;
  evidence: Array<Record<string, unknown>>;
  usageRules: Array<Record<string, unknown>>;
};

function rule(
  id: string,
  versionId: string,
  dimension: string,
  status: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    fontVersionId: versionId,
    licenseId: 'lic_ofl',
    dimension,
    status,
    conditions: [`${dimension} ${status} condition.`],
    evidenceIds: ['ev_a'],
    ruleVersion: 'v1',
    reviewedAt: null,
    ...overrides,
  };
}

function baseDataset(): FixtureDataset {
  return {
    schemaVersion: '1.0',
    pipelineVersion: '0.1.0',
    generatedAt: TIMESTAMP,
    families: [
      {
        id: 'fam_ofl',
        name: 'OFL Sans',
        normalizedName: 'oflsans',
        aliases: [],
        tags: [],
        tier: 'deep',
        rights: 'own-cc0',
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
      },
      {
        id: 'fam_conflict',
        name: 'Conflict Sans',
        normalizedName: 'conflictsans',
        aliases: [],
        tags: [],
        tier: 'deep',
        rights: 'own-cc0',
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
      },
      {
        id: 'fam_unknown',
        name: 'Unknown Sans',
        normalizedName: 'unknownsans',
        aliases: [],
        tags: [],
        tier: 'deep',
        rights: 'own-cc0',
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
      },
      {
        id: 'fam_ambiguous',
        name: 'Ambiguous Sans',
        normalizedName: 'ambiguoussans',
        aliases: [],
        tags: [],
        tier: 'deep',
        rights: 'own-cc0',
        createdAt: TIMESTAMP,
        updatedAt: TIMESTAMP,
      },
    ],
    versions: [
      {
        id: 'ver_ofl',
        fontFamilyId: 'fam_ofl',
        version: '1.0',
        repositoryCommit: 'aaaaaaa',
        sourceType: 'official_repository',
        verificationStatus: 'official_verified',
        evidenceIds: ['ev_a'],
        createdAt: TIMESTAMP,
      },
      {
        id: 'ver_conflict',
        fontFamilyId: 'fam_conflict',
        version: '2.0',
        repositoryCommit: 'bbbbbbb',
        sourceType: 'official_repository',
        verificationStatus: 'conflicting',
        evidenceIds: ['ev_a', 'ev_b'],
        createdAt: TIMESTAMP,
      },
      {
        id: 'ver_unknown',
        fontFamilyId: 'fam_unknown',
        version: '3.0',
        repositoryCommit: 'ccccccc',
        sourceType: 'official_repository',
        verificationStatus: 'needs_review',
        evidenceIds: ['ev_a'],
        createdAt: TIMESTAMP,
      },
      {
        id: 'ver_amb_1',
        fontFamilyId: 'fam_ambiguous',
        version: '1.0',
        repositoryCommit: 'ddddddd',
        sourceType: 'official_repository',
        verificationStatus: 'official_verified',
        evidenceIds: ['ev_a'],
        createdAt: TIMESTAMP,
      },
      {
        id: 'ver_amb_2',
        fontFamilyId: 'fam_ambiguous',
        version: '2.0',
        repositoryCommit: 'eeeeeee',
        sourceType: 'official_repository',
        verificationStatus: 'official_verified',
        evidenceIds: ['ev_a'],
        createdAt: TIMESTAMP,
      },
    ],
    files: [
      {
        id: 'file_ofl',
        fontVersionId: 'ver_ofl',
        filename: 'OflSans.ttf',
        format: 'ttf',
        sourceUrl: 'https://example.test/OflSans.ttf',
        sha256: FONT_SHA,
        fileSize: FONT_BYTES.length,
      },
    ],
    licenses: [
      {
        id: 'lic_ofl',
        canonicalName: 'OFL-1.1',
        spdxId: 'OFL-1.1',
        category: 'open',
        officialUrl: 'https://spdx.org/licenses/OFL-1.1.html',
        redistributionPolicy: 'redistributable',
        textHash: null,
        textStorage: 'external_only',
        rights: 'own-cc0',
      },
    ],
    evidence: [
      {
        id: 'ev_a',
        sourceId: 'src-a',
        sourceType: 'license_file',
        sourceUrl: 'https://example.test/OFL.txt',
        sourceRevision: 'aaaaaaa',
        contentHash: EVIDENCE_HASH_A,
        retrievedAt: TIMESTAMP,
        verifiedAt: TIMESTAMP,
        verificationStatus: 'official_verified',
        textStorage: 'external_only',
        rights: 'third-party-original',
      },
      {
        id: 'ev_b',
        sourceId: 'src-b',
        sourceType: 'license_file',
        sourceUrl: 'https://example.test/OFL-alt.txt',
        contentHash: EVIDENCE_HASH_B,
        retrievedAt: TIMESTAMP,
        verifiedAt: null,
        verificationStatus: 'community_submitted',
        textStorage: 'external_only',
        rights: 'third-party-original',
      },
    ],
    usageRules: [
      rule('rule_ofl_web', 'ver_ofl', 'commercial_website', 'allowed', {
        conditions: ['Keep the license notice.'],
      }),
      rule('rule_ofl_app', 'ver_ofl', 'mobile_app', 'conditional', {
        conditions: ['Keep the license notice.', 'Do not sell the font by itself.'],
      }),
      rule('rule_ofl_resale', 'ver_ofl', 'standalone_resale', 'restricted', {
        conditions: ['Do not sell the font by itself.'],
      }),
      rule('rule_conflict_web', 'ver_conflict', 'commercial_website', 'conflicting', {
        conditions: ['Conflicting sources.'],
        evidenceIds: ['ev_a', 'ev_b'],
        ruleVersion: 'conflict-v1',
      }),
      rule('rule_unknown_web', 'ver_unknown', 'commercial_website', 'unknown', {
        conditions: ['Unreviewed source.'],
        ruleVersion: 'unknown-v1',
      }),
      rule('rule_amb1_web', 'ver_amb_1', 'commercial_website', 'allowed'),
      rule('rule_amb2_web', 'ver_amb_2', 'commercial_website', 'allowed'),
    ],
  };
}

async function writeFileAt(path: string, content: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function writeDataset(path: string, dataset: FixtureDataset): Promise<string> {
  const text = JSON.stringify(dataset, null, 2) + '\n';
  await writeFileAt(path, text);
  return sha256(Buffer.from(text));
}

describe('lockfile scanner, generator, and drift', () => {
  let temp: string;
  let projectDir: string;
  let datasetPath: string;
  let datasetSha: string;
  let fontAbs: string;

  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), 'fontledger-lock-'));
    projectDir = join(temp, 'project');
    datasetPath = join(temp, 'dataset.json');
    fontAbs = resolve(projectDir, 'public/fonts/OflSans.ttf');
    fontMetaByPath.clear();
    datasetSha = await writeDataset(datasetPath, baseDataset());
  });

  afterEach(async () => {
    fontMetaByPath.clear();
    await rm(temp, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function writeCleanProject(): Promise<void> {
    await writeFileAt(
      join(projectDir, 'package.json'),
      JSON.stringify({ dependencies: { '@fontsource/ofl-sans': '^5.0.0' } }, null, 2) + '\n',
    );
    await writeFileAt(
      join(projectDir, 'styles/site.css'),
      [
        '@font-face {',
        '  font-family: "OFL Sans";',
        '  src: url("../public/fonts/OflSans.ttf") format("truetype");',
        '  font-weight: 400;',
        '  font-style: normal;',
        '}',
        '',
      ].join('\n'),
    );
    await writeFileAt(fontAbs, FONT_BYTES);
    fontMetaByPath.set(fontAbs, { familyName: 'OFL Sans', fontRevision: 1.0 });
  }

  it('scans package.json, CSS @font-face and local font directories', async () => {
    await writeCleanProject();
    const scanned = await scanProject(projectDir);
    expect(scanned.packageFonts).toEqual([
      { name: 'ofl-sans', packageName: '@fontsource/ofl-sans', packageVersion: '^5.0.0' },
    ]);
    expect(scanned.cssBlocks).toHaveLength(1);
    expect(scanned.cssBlocks[0]).toMatchObject({
      relPath: 'styles/site.css',
      family: 'OFL Sans',
      weight: '400',
      style: 'normal',
      urls: ['../public/fonts/OflSans.ttf'],
    });
    expect(scanned.cssBlocks[0].localFonts).toHaveLength(1);
    expect(scanned.localFonts).toHaveLength(1);
    expect(scanned.localFonts[0]).toMatchObject({
      relPath: 'public/fonts/OflSans.ttf',
      filename: 'OflSans.ttf',
      format: 'ttf',
      sha256: FONT_SHA,
      familyName: 'OFL Sans',
      fontVersion: '1',
    });
  });

  it('generates a pinned, evidence-backed lockfile with family, version, file SHA256 and dimensions', async () => {
    await writeCleanProject();
    const outputPath = join(temp, 'font-license.lock.json');
    const result = await generateLockfile({
      projectDir,
      datasetPath,
      release: 'data-v0.5.0',
      outputPath,
    });
    expect(result.exitCode).toBe(0);
    const lock = JSON.parse(await readFile(outputPath, 'utf8')) as Awaited<
      ReturnType<typeof generateLockfile>
    >['lockfile'];
    expect(lock.dataset).toMatchObject({
      release: 'data-v0.5.0',
      sha256: datasetSha,
      schemaVersion: '1.0',
      pipelineVersion: '0.1.0',
      generatedAt: TIMESTAMP,
    });
    expect(lock.policy).toEqual({
      dimensions: ['commercial_website'],
      blockingStatuses: ['restricted', 'unknown', 'conflicting'],
    });
    expect(lock.uses).toHaveLength(1);
    const use = lock.uses[0];
    expect(use.resolution).toBe('file_sha256');
    expect(use.status).toBe('allowed');
    expect(use.blocking).toBe(false);
    expect(use.family).toMatchObject({ id: 'fam_ofl', name: 'OFL Sans', normalizedName: 'oflsans' });
    expect(use.version).toMatchObject({
      id: 'ver_ofl',
      version: '1.0',
      repositoryCommit: 'aaaaaaa',
      verificationStatus: 'official_verified',
    });
    expect(use.sources.map((source) => source.kind).sort()).toEqual([
      'css-font-face',
      'local-file',
      'package.json',
    ]);
    expect(use.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          origin: 'dataset',
          fileId: 'file_ofl',
          sha256: FONT_SHA,
          filename: 'OflSans.ttf',
        }),
        expect.objectContaining({
          origin: 'project',
          path: 'public/fonts/OflSans.ttf',
          sha256: FONT_SHA,
          matchedDatasetFileId: 'file_ofl',
        }),
      ]),
    );
    expect(use.dimensions).toHaveLength(1);
    expect(use.dimensions[0]).toMatchObject({
      dimension: 'commercial_website',
      status: 'allowed',
      ruleId: 'rule_ofl_web',
      ruleVersion: 'v1',
      license: { id: 'lic_ofl', spdxId: 'OFL-1.1', category: 'open' },
    });
    expect(use.dimensions[0].evidence).toEqual([
      expect.objectContaining({
        id: 'ev_a',
        sourceUrl: 'https://example.test/OFL.txt',
        contentHash: EVIDENCE_HASH_A,
        verificationStatus: 'official_verified',
      }),
    ]);
    expect(lock.summary).toEqual({
      uses: 1,
      resolved: 1,
      unresolved: 0,
      blocking: 0,
      statuses: { allowed: 1, conditional: 0, restricted: 0, unknown: 0, conflicting: 0 },
    });
  });

  it('is byte-for-byte reproducible for the same release and inputs', async () => {
    await writeCleanProject();
    const firstPath = join(temp, 'first.lock.json');
    const secondPath = join(temp, 'second.lock.json');
    await generateLockfile({ projectDir, datasetPath, release: 'data-v0.5.0', outputPath: firstPath });
    await generateLockfile({ projectDir, datasetPath, release: 'data-v0.5.0', outputPath: secondPath });
    expect(await readFile(firstPath, 'utf8')).toBe(await readFile(secondPath, 'utf8'));
  });

  it('rejects silent latest and invalid releases', async () => {
    await writeCleanProject();
    await expect(
      generateLockfile({ projectDir, datasetPath, release: 'latest' }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      generateLockfile({ projectDir, datasetPath, release: '' }),
    ).rejects.toBeInstanceOf(LockfileInputError);
  });

  it('blocks unknown/unmatched inputs while still writing the lockfile', async () => {
    await writeCleanProject();
    await writeFileAt(
      join(projectDir, 'styles/mystery.css'),
      '@font-face { font-family: "Mystery Web"; src: url("https://cdn.example.test/mystery.woff2") format("woff2"); }\n',
    );
    const unknownAbs = resolve(projectDir, 'public/fonts/Unknown.ttf');
    await writeFileAt(unknownAbs, Buffer.from('unknown-font-bytes'));
    fontMetaByPath.set(unknownAbs, { familyName: 'Unlisted Sans', fontRevision: 1.0 });
    const outputPath = join(temp, 'blocking.lock.json');

    const result = await generateLockfile({
      projectDir,
      datasetPath,
      release: 'data-v0.5.0',
      outputPath,
    });
    expect(result.exitCode).toBe(1);
    expect(result.lockfile.summary).toMatchObject({
      uses: 3,
      resolved: 1,
      unresolved: 2,
      blocking: 2,
      statuses: { allowed: 1, conditional: 0, restricted: 0, unknown: 2, conflicting: 0 },
    });
    const mystery = result.lockfile.uses.find((use) => use.inputNames.includes('Mystery Web'));
    expect(mystery).toBeDefined();
    expect(mystery).toMatchObject({
      resolution: 'unmatched',
      status: 'unknown',
      blocking: true,
      family: null,
      version: null,
    });
    expect(mystery?.blockingReasons).toEqual(
      ['dimension:commercial_website:unknown', 'unmatched_family'],
    );
    expect(mystery?.sources[0]).toMatchObject({
      kind: 'css-font-face',
      path: 'styles/mystery.css',
      urls: ['https://cdn.example.test/mystery.woff2'],
    });
    expect(mystery?.dimensions[0]).toMatchObject({
      status: 'unknown',
      reason: 'family_not_found',
      ruleId: null,
    });

    const unlisted = result.lockfile.uses.find((use) => use.inputNames.includes('Unlisted Sans'));
    expect(unlisted).toMatchObject({ resolution: 'unmatched', blocking: true });
    expect(unlisted?.files).toEqual([
      expect.objectContaining({
        origin: 'project',
        path: 'public/fonts/Unknown.ttf',
        filename: 'Unknown.ttf',
      }),
    ]);
    expect(await readFile(outputPath, 'utf8')).toContain('"Mystery Web"');
  });

  it('keeps unknown, conflicting, and ambiguous versions blocking by default', async () => {
    await writeFileAt(
      join(projectDir, 'package.json'),
      JSON.stringify({
        dependencies: {
          '@fontsource/conflict-sans': '1.0.0',
          '@fontsource/unknown-sans': '1.0.0',
          '@fontsource/ambiguous-sans': '1.0.0',
        },
      }),
    );
    const result = await generateLockfile({ projectDir, datasetPath, release: 'data-v0.5.0' });
    expect(result.exitCode).toBe(1);
    expect(result.lockfile.summary).toMatchObject({
      uses: 3,
      resolved: 2,
      unresolved: 1,
      blocking: 3,
      statuses: { allowed: 0, conditional: 0, restricted: 0, unknown: 2, conflicting: 1 },
    });
    const conflict = result.lockfile.uses.find((use) => use.family?.name === 'Conflict Sans');
    expect(conflict).toMatchObject({
      resolution: 'family_name',
      status: 'conflicting',
      blocking: true,
    });
    expect(conflict?.dimensions[0]).toMatchObject({
      status: 'conflicting',
      evidenceIds: ['ev_a', 'ev_b'],
    });
    const unknown = result.lockfile.uses.find((use) => use.family?.name === 'Unknown Sans');
    expect(unknown).toMatchObject({ status: 'unknown', blocking: true });
    const ambiguous = result.lockfile.uses.find((use) => use.family?.name === 'Ambiguous Sans');
    expect(ambiguous).toMatchObject({
      resolution: 'ambiguous_version',
      status: 'unknown',
      blocking: true,
      version: null,
    });
    expect(ambiguous?.blockingReasons).toContain('ambiguous_version');
    expect(ambiguous?.dimensions[0]).toMatchObject({
      status: 'unknown',
      reason: 'ambiguous_version',
    });
  });

  it('honors selected dimensions and treats missing rules as unknown', async () => {
    await writeCleanProject();
    const restricted = await generateLockfile({
      projectDir,
      datasetPath,
      release: 'data-v0.5.0',
      dimensions: ['commercial_website', 'standalone_resale'],
    });
    expect(restricted.exitCode).toBe(1);
    expect(restricted.lockfile.policy.dimensions).toEqual([
      'commercial_website',
      'standalone_resale',
    ]);
    expect(restricted.lockfile.uses[0]).toMatchObject({
      status: 'restricted',
      blocking: true,
    });
    expect(restricted.lockfile.uses[0].blockingReasons).toContain(
      'dimension:standalone_resale:restricted',
    );

    const missing = await generateLockfile({
      projectDir,
      datasetPath,
      release: 'data-v0.5.0',
      dimensions: ['desktop_software'],
    });
    expect(missing.exitCode).toBe(1);
    expect(missing.lockfile.uses[0].dimensions[0]).toMatchObject({
      dimension: 'desktop_software',
      status: 'unknown',
      reason: 'rule_missing',
      ruleId: null,
    });
  });

  it('reports no drift against identical locked data and keeps reports deterministic', async () => {
    await writeCleanProject();
    const lockfilePath = join(temp, 'font-license.lock.json');
    await generateLockfile({ projectDir, datasetPath, release: 'data-v0.5.0', outputPath: lockfilePath });
    const first = await driftLockfile({
      lockfilePath,
      datasetPath,
      currentRelease: 'data-v0.5.0',
    });
    const second = await driftLockfile({
      lockfilePath,
      datasetPath,
      currentRelease: 'data-v0.5.0',
    });
    expect(first.exitCode).toBe(0);
    expect(first.report.findings).toEqual([]);
    expect(first.report.summary).toEqual({
      usesChecked: 1,
      errors: 0,
      warnings: 0,
      blocking: false,
      exitCode: 0,
    });
    expect(first.sarif.version).toBe('2.1.0');
    expect(first.sarif.runs[0].results).toEqual([]);
    expect(JSON.stringify(first.report)).toBe(JSON.stringify(second.report));
  });

  it('blocks status drift and blocking statuses, and maps findings to SARIF', async () => {
    await writeCleanProject();
    const lockfilePath = join(temp, 'font-license.lock.json');
    await generateLockfile({ projectDir, datasetPath, release: 'data-v0.5.0', outputPath: lockfilePath });

    const next = baseDataset();
    const ruleToChange = next.usageRules.find((item) => item.id === 'rule_ofl_web')!;
    ruleToChange.status = 'restricted';
    const nextPath = join(temp, 'dataset-v0.5.1.json');
    await writeDataset(nextPath, next);

    const result = await driftLockfile({
      lockfilePath,
      datasetPath: nextPath,
      currentRelease: 'data-v0.5.1',
    });
    expect(result.exitCode).toBe(1);
    expect(result.report.summary).toMatchObject({ errors: 2, warnings: 2, blocking: true, exitCode: 1 });
    const codes = result.report.findings.map((finding) => finding.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        'dataset_release_changed',
        'dataset_hash_changed',
        'status_changed',
        'blocking_status',
      ]),
    );
    expect(result.report.findings.find((f) => f.code === 'status_changed')).toMatchObject({
      severity: 'error',
      locked: { status: 'allowed' },
      current: { status: 'restricted' },
    });
    expect(result.report.findings.find((f) => f.code === 'blocking_status')).toMatchObject({
      severity: 'error',
      dimension: 'commercial_website',
      current: { status: 'restricted' },
    });
    expect(result.sarif.runs[0].results.some((entry) => entry.level === 'error' && entry.ruleId === 'status_changed')).toBe(true);
    expect(result.sarif.runs[0].results.some((entry) => entry.level === 'warning' && entry.ruleId === 'dataset_release_changed')).toBe(true);
  });

  it.each(['unknown', 'conflicting'])('blocks drift when current status becomes %s', async (status) => {
    await writeCleanProject();
    const lockfilePath = join(temp, 'font-license.lock.json');
    await generateLockfile({ projectDir, datasetPath, release: 'data-v0.5.0', outputPath: lockfilePath });
    const next = baseDataset();
    const ruleToChange = next.usageRules.find((item) => item.id === 'rule_ofl_web')!;
    ruleToChange.status = status;
    const nextPath = join(temp, `dataset-${status}.json`);
    await writeDataset(nextPath, next);

    const result = await driftLockfile({
      lockfilePath,
      datasetPath: nextPath,
      currentRelease: 'data-v0.5.1',
    });
    expect(result.exitCode).toBe(1);
    expect(result.report.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'status_changed', severity: 'error' }),
        expect.objectContaining({
          code: 'blocking_status',
          severity: 'error',
          dimension: 'commercial_website',
          current: { status },
        }),
      ]),
    );
  });

  it('reports condition changes as warnings and release-only changes as non-blocking', async () => {
    await writeCleanProject();
    const lockfilePath = join(temp, 'font-license.lock.json');
    await generateLockfile({ projectDir, datasetPath, release: 'data-v0.5.0', outputPath: lockfilePath });
    const next = baseDataset();
    next.generatedAt = '2026-12-11T00:00:00.000Z';
    const ruleToChange = next.usageRules.find((item) => item.id === 'rule_ofl_web')!;
    ruleToChange.conditions = ['Updated condition requiring review.'];
    const nextPath = join(temp, 'dataset-conditions.json');
    await writeDataset(nextPath, next);

    const defaultResult = await driftLockfile({
      lockfilePath,
      datasetPath: nextPath,
      currentRelease: 'data-v0.5.1',
    });
    expect(defaultResult.exitCode).toBe(0);
    expect(defaultResult.report.summary).toMatchObject({ errors: 0, warnings: 3, blocking: false, exitCode: 0 });
    expect(defaultResult.report.findings.map((finding) => finding.code)).toEqual(
      expect.arrayContaining(['dataset_release_changed', 'dataset_hash_changed', 'conditions_changed']),
    );
    expect(defaultResult.report.findings.find((f) => f.code === 'conditions_changed')).toMatchObject({
      severity: 'warning',
      current: { conditions: ['Updated condition requiring review.'] },
    });

    const strict = await driftLockfile({
      lockfilePath,
      datasetPath: nextPath,
      currentRelease: 'data-v0.5.1',
      failOn: 'warning',
    });
    expect(strict.exitCode).toBe(1);
    expect(strict.report.summary).toMatchObject({ blocking: true, exitCode: 1 });
  });

  it('flags evidence, file, rule, and version drift', async () => {
    await writeCleanProject();
    const lockfilePath = join(temp, 'font-license.lock.json');
    await generateLockfile({ projectDir, datasetPath, release: 'data-v0.5.0', outputPath: lockfilePath });

    const evidenceChanged = baseDataset();
    evidenceChanged.evidence[0].contentHash = 'c'.repeat(64);
    const evidencePath = join(temp, 'dataset-evidence.json');
    await writeDataset(evidencePath, evidenceChanged);
    const evidenceResult = await driftLockfile({
      lockfilePath,
      datasetPath: evidencePath,
      currentRelease: 'data-v0.5.1',
    });
    expect(evidenceResult.exitCode).toBe(1);
    expect(evidenceResult.report.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'evidence_changed', severity: 'error', dimension: 'commercial_website' }),
      ]),
    );

    const fileChanged = baseDataset();
    fileChanged.files[0].sha256 = 'd'.repeat(64);
    const filePath = join(temp, 'dataset-file.json');
    await writeDataset(filePath, fileChanged);
    const fileResult = await driftLockfile({
      lockfilePath,
      datasetPath: filePath,
      currentRelease: 'data-v0.5.1',
    });
    expect(fileResult.exitCode).toBe(1);
    expect(fileResult.report.findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'file_hash_changed', severity: 'error' })]),
    );

    const ruleMissing = baseDataset();
    ruleMissing.usageRules = ruleMissing.usageRules.filter((item) => item.id !== 'rule_ofl_web');
    const rulePath = join(temp, 'dataset-rule.json');
    await writeDataset(rulePath, ruleMissing);
    const ruleResult = await driftLockfile({
      lockfilePath,
      datasetPath: rulePath,
      currentRelease: 'data-v0.5.1',
    });
    expect(ruleResult.exitCode).toBe(1);
    expect(ruleResult.report.findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'rule_missing', severity: 'error' })]),
    );

    const versionMissing = baseDataset();
    versionMissing.versions = versionMissing.versions.filter((item) => item.id !== 'ver_ofl');
    const versionPath = join(temp, 'dataset-version.json');
    await writeDataset(versionPath, versionMissing);
    const versionResult = await driftLockfile({
      lockfilePath,
      datasetPath: versionPath,
      currentRelease: 'data-v0.5.1',
    });
    expect(versionResult.exitCode).toBe(1);
    expect(versionResult.report.findings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'version_missing', severity: 'error' })]),
    );
  });

  it('keeps unresolved lock entries blocking in drift checks', async () => {
    await writeFileAt(
      join(projectDir, 'package.json'),
      JSON.stringify({ dependencies: { '@fontsource/not-in-dataset': '1.0.0' } }),
    );
    const lockfilePath = join(temp, 'unresolved.lock.json');
    const generated = await generateLockfile({
      projectDir,
      datasetPath,
      release: 'data-v0.5.0',
      outputPath: lockfilePath,
    });
    expect(generated.exitCode).toBe(1);
    const result = await driftLockfile({
      lockfilePath,
      datasetPath,
      currentRelease: 'data-v0.5.0',
    });
    expect(result.exitCode).toBe(1);
    expect(result.report.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'unresolved_usage', severity: 'error' }),
      ]),
    );
  });

  it('writes JSON and SARIF reports through the CLI and returns CI exit codes', async () => {
    await writeCleanProject();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const generateCode = await lockfileCommand([
      'generate',
      '--project',
      projectDir,
      '--dataset',
      datasetPath,
      '--release',
      'data-v0.5.0',
    ]);
    expect(generateCode).toBe(0);
    const lockfilePath = join(projectDir, 'font-license.lock.json');
    expect(JSON.parse(await readFile(lockfilePath, 'utf8'))).toMatchObject({
      dataset: { release: 'data-v0.5.0' },
    });

    const next = baseDataset();
    const ruleToChange = next.usageRules.find((item) => item.id === 'rule_ofl_web')!;
    ruleToChange.status = 'restricted';
    const nextPath = join(temp, 'dataset-cli.json');
    await writeDataset(nextPath, next);
    const jsonPath = join(temp, 'report.json');
    const sarifPath = join(temp, 'report.sarif');
    const driftCode = await lockfileCommand([
      'drift',
      '--lock',
      lockfilePath,
      '--dataset',
      nextPath,
      '--release',
      'data-v0.5.1',
      '--json',
      jsonPath,
      '--sarif',
      sarifPath,
    ]);
    expect(driftCode).toBe(1);
    const report = JSON.parse(await readFile(jsonPath, 'utf8')) as {
      summary: { exitCode: number; errors: number };
    };
    expect(report.summary.exitCode).toBe(1);
    expect(report.summary.errors).toBeGreaterThan(0);
    const sarif = JSON.parse(await readFile(sarifPath, 'utf8')) as {
      version: string;
      runs: Array<{ results: Array<{ ruleId: string }> }>;
    };
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs[0].results.some((entry) => entry.ruleId === 'status_changed')).toBe(true);

    await expect(
      lockfileCommand([
        'generate',
        '--project',
        projectDir,
        '--dataset',
        datasetPath,
        '--release',
        'latest',
      ]),
    ).rejects.toMatchObject({ exitCode: 2 });
    expect(log).toHaveBeenCalled();
  });

  it('matches the checked-in JSON Schema artifact', async () => {
    const artifact = JSON.parse(
      await readFile(resolve('schema/font-license.lock.schema.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(artifact).toEqual(lockfileJsonSchema());
  });
});
