import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validate } from './commands.js';
import {
  applyCoverageRequests,
  parseCoverageRequestIssue,
  updateCoverageRequests,
  type ParsedCoverageRequest,
} from './coverage-requests.js';
import { CoverageRequestsRecord } from './schema.js';
import { getDataDir, readJson, setDataDir, writeJson } from './util.js';

function requestBody(
  overrides: {
    familyName?: string;
    officialUrl?: string;
    licenseUrl?: string;
    confirmed?: boolean;
  } = {},
): string {
  const values = {
    familyName: 'Example Sans',
    officialUrl: 'https://example.com/example-sans',
    licenseUrl: '',
    confirmed: true,
    ...overrides,
  };
  return [
    '### Family name',
    '',
    values.familyName,
    '',
    '### Official URL',
    '',
    values.officialUrl,
    '',
    '### Official license URL (optional)',
    '',
    values.licenseUrl,
    '',
    '### Confirmation',
    '',
    `- [${values.confirmed ? 'X' : ' '}] I have not attached font files or included confidential information or personal data.`,
    '',
  ].join('\n');
}

function issuePayload(
  body: string,
  options: { number?: number; labels?: string[]; createdAt?: string } = {},
) {
  const number = options.number ?? 10;
  return {
    number,
    url: `https://github.com/yyxiong/fontledger/issues/${number}`,
    title: `[Family request] Test`,
    body,
    author: { login: 'alice' },
    createdAt: options.createdAt ?? '2026-12-16T00:00:00.000Z',
    labels: (options.labels ?? ['coverage-request']).map((name) => ({ name })),
  };
}

function parsedRequest(
  issueNumber: number,
  familyName: string,
  overrides: {
    officialUrl?: string;
    licenseUrl?: string | null;
    requestedAt?: string;
  } = {},
): ParsedCoverageRequest {
  const family = familyName.replace(/\s+/g, ' ').trim();
  return {
    issueNumber,
    issueUrl: `https://github.com/yyxiong/fontledger/issues/${issueNumber}`,
    requestedAt: overrides.requestedAt ?? `2026-12-${String(10 + issueNumber).padStart(2, '0')}T00:00:00.000Z`,
    familyName: family,
    normalizedName: family.toLowerCase(),
    officialUrl: overrides.officialUrl ?? `https://example.com/${encodeURIComponent(family.toLowerCase().replace(/\s+/g, '-'))}`,
    licenseUrl: overrides.licenseUrl ?? null,
  };
}

describe('parseCoverageRequestIssue', () => {
  it('parses family name and official links while ignoring author data', () => {
    const parsed = parseCoverageRequestIssue(
      issuePayload(
        requestBody({
          familyName: '  Example   Sans  ',
          officialUrl: 'https://github.com/example/fonts',
          licenseUrl: 'https://github.com/example/fonts/blob/main/OFL.txt',
        }),
        { number: 77, createdAt: '2026-12-15T08:00:00.000Z' },
      ),
    );
    expect(parsed).toEqual({
      issueNumber: 77,
      issueUrl: 'https://github.com/yyxiong/fontledger/issues/77',
      requestedAt: '2026-12-15T08:00:00.000Z',
      familyName: 'Example Sans',
      normalizedName: 'example sans',
      officialUrl: 'https://github.com/example/fonts',
      licenseUrl: 'https://github.com/example/fonts/blob/main/OFL.txt',
    });
  });

  it('rejects issues without the public label, confirmation or safe official links', () => {
    expect(() =>
      parseCoverageRequestIssue(issuePayload(requestBody(), { labels: ['bug'] })),
    ).toThrow(/coverage-request label/);
    expect(() =>
      parseCoverageRequestIssue(issuePayload(requestBody({ confirmed: false }))),
    ).toThrow(/confirmation/);
    expect(() =>
      parseCoverageRequestIssue(
        issuePayload(requestBody({ officialUrl: 'http://example.com/font' })),
      ),
    ).toThrow(/HTTPS URL/);
    expect(() =>
      parseCoverageRequestIssue(
        issuePayload(requestBody({ officialUrl: 'https://user:pass@example.com/font' })),
      ),
    ).toThrow(/HTTPS URL/);
    expect(() =>
      parseCoverageRequestIssue(
        issuePayload(requestBody({ familyName: 'https://example.com/font' })),
      ),
    ).toThrow(/not a URL or markup/);
    expect(() =>
      parseCoverageRequestIssue(issuePayload(requestBody({ familyName: '   ' }))),
    ).toThrow(/required/);
  });
});

describe('coverage requests queue', () => {
  let temp: string;
  let original: string;

  beforeEach(async () => {
    original = getDataDir();
    temp = await mkdtemp(join(tmpdir(), 'fontledger-coverage-'));
    setDataDir(temp);
    await writeJson(join(temp, 'sources.json'), []);
    await writeJson(join(temp, 'imports', 'candidates.json'), []);
    await writeJson(join(temp, 'evidence', 'ev_inter.json'), {
      id: 'ev_inter',
      sourceId: 'test-source',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/Inter/OFL.txt',
      contentHash: 'a'.repeat(64),
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'needs_review',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
    await writeJson(join(temp, 'families', 'fam_inter.json'), {
      id: 'fam_inter',
      name: 'Inter',
      normalizedName: 'inter',
      aliases: ['Inter Variable'],
      tags: [],
      rights: 'own-cc0',
      createdAt: '2026-12-03T00:00:00.000Z',
      updatedAt: '2026-12-03T00:00:00.000Z',
    });
    await writeJson(join(temp, 'versions', 'ver_inter.json'), {
      id: 'ver_inter',
      fontFamilyId: 'fam_inter',
      version: '1.0',
      repositoryCommit: null,
      sourceType: 'official_repository',
      verificationStatus: 'needs_review',
      evidenceIds: ['ev_inter'],
      createdAt: '2026-12-03T00:00:00.000Z',
    });
  });

  afterEach(async () => {
    setDataDir(original);
    await rm(temp, { recursive: true, force: true });
  });

  it('groups by normalized family name, counts frequency, orders by frequency and marks covered families', async () => {
    const result = await updateCoverageRequests(
      [
        parsedRequest(1, 'Alpha Sans', {
          officialUrl: 'https://example.com/alpha',
          requestedAt: '2026-12-10T00:00:00.000Z',
        }),
        parsedRequest(2, ' alpha   sans ', {
          officialUrl: 'https://github.com/example/alpha',
          licenseUrl: 'https://github.com/example/alpha/blob/main/OFL.txt',
          requestedAt: '2026-12-12T00:00:00.000Z',
        }),
        parsedRequest(3, 'Beta Sans'),
        parsedRequest(4, 'Inter Variable'),
      ],
      { now: '2026-12-17T10:00:00.000Z' },
    );
    expect(result.status).toBe('applied');
    expect(result.processedIssueNumbers).toEqual([1, 2, 3, 4]);
    expect(result.entriesTotal).toBe(3);
    expect(result.warnings).toEqual([
      expect.stringContaining('already covered by fam_inter'),
    ]);

    const queue = await readJson<{
      generatedAt: string;
      entries: Array<Record<string, unknown>>;
    }>(join(temp, 'imports', 'coverage-requests.json'));
    expect(CoverageRequestsRecord.safeParse(queue).success).toBe(true);
    expect(queue.generatedAt).toBe('2026-12-17T10:00:00.000Z');
    expect(
      queue.entries.map((entry) => ({
        familyName: entry.familyName,
        normalizedName: entry.normalizedName,
        status: entry.status,
        knownFamilyId: entry.knownFamilyId,
        requestCount: entry.requestCount,
        issueNumbers: entry.issueNumbers,
        officialUrl: entry.officialUrl,
        licenseUrl: entry.licenseUrl,
      })),
    ).toEqual([
      {
        familyName: 'alpha sans',
        normalizedName: 'alpha sans',
        status: 'queued',
        knownFamilyId: null,
        requestCount: 2,
        issueNumbers: [1, 2],
        officialUrl: 'https://github.com/example/alpha',
        licenseUrl: 'https://github.com/example/alpha/blob/main/OFL.txt',
      },
      {
        familyName: 'Beta Sans',
        normalizedName: 'beta sans',
        status: 'queued',
        knownFamilyId: null,
        requestCount: 1,
        issueNumbers: [3],
        officialUrl: 'https://example.com/beta-sans',
        licenseUrl: null,
      },
      {
        familyName: 'Inter Variable',
        normalizedName: 'inter variable',
        status: 'already_covered',
        knownFamilyId: 'fam_inter',
        requestCount: 1,
        issueNumbers: [4],
        officialUrl: 'https://example.com/inter-variable',
        licenseUrl: null,
      },
    ]);

    const before = await readFile(join(temp, 'imports', 'coverage-requests.json'), 'utf8');
    const again = await updateCoverageRequests(
      [
        parsedRequest(1, 'Alpha Sans', {
          officialUrl: 'https://example.com/alpha',
          requestedAt: '2026-12-10T00:00:00.000Z',
        }),
        parsedRequest(2, ' alpha   sans ', {
          officialUrl: 'https://github.com/example/alpha',
          licenseUrl: 'https://github.com/example/alpha/blob/main/OFL.txt',
          requestedAt: '2026-12-12T00:00:00.000Z',
        }),
        parsedRequest(3, 'Beta Sans'),
        parsedRequest(4, 'Inter Variable'),
      ],
      { now: '2026-12-18T10:00:00.000Z' },
    );
    expect(again.status).toBe('unchanged');
    expect(again.warnings).toHaveLength(1);
    expect(await readFile(join(temp, 'imports', 'coverage-requests.json'), 'utf8')).toBe(before);
  });

  it('moves an edited issue between family groups without double counting', async () => {
    await updateCoverageRequests(
      [parsedRequest(1, 'Alpha Sans'), parsedRequest(2, 'Alpha Sans')],
      { now: '2026-12-17T10:00:00.000Z' },
    );
    const result = await updateCoverageRequests(
      [
        {
          ...parsedRequest(1, 'Alpha Sans'),
          familyName: 'Alpha Display',
          normalizedName: 'alpha display',
          officialUrl: 'https://example.com/alpha-display',
        },
      ],
      { now: '2026-12-18T10:00:00.000Z' },
    );
    expect(result.status).toBe('applied');
    const queue = await readJson<{
      entries: Array<{ normalizedName: string; requestCount: number; issueNumbers: number[] }>;
    }>(join(temp, 'imports', 'coverage-requests.json'));
    expect(
      queue.entries.map((entry) => ({
        normalizedName: entry.normalizedName,
        requestCount: entry.requestCount,
        issueNumbers: entry.issueNumbers,
      })),
    ).toEqual([
      { normalizedName: 'alpha display', requestCount: 1, issueNumbers: [1] },
      { normalizedName: 'alpha sans', requestCount: 1, issueNumbers: [2] },
    ]);
  });

  it('does not write on dry-run and reports rejected issue files without touching the queue', async () => {
    const dry = await updateCoverageRequests([parsedRequest(1, 'Dry Run Sans')], {
      dryRun: true,
      now: '2026-12-17T10:00:00.000Z',
    });
    expect(dry.status).toBe('applied');
    expect(dry.dryRun).toBe(true);
    await expect(readFile(join(temp, 'imports', 'coverage-requests.json'), 'utf8')).rejects.toThrow();

    const issuePath = join(temp, 'issue.json');
    const reportPath = join(temp, 'report.json');
    await writeJson(
      issuePath,
      issuePayload(requestBody({ officialUrl: 'http://example.com/font' })),
    );
    const rejected = await applyCoverageRequests({ issueFile: issuePath, reportPath });
    expect(rejected.status).toBe('rejected');
    expect(rejected.reason).toMatch(/HTTPS URL/);
    expect(await readJson(reportPath)).toMatchObject({ status: 'rejected' });
    await expect(readFile(join(temp, 'imports', 'coverage-requests.json'), 'utf8')).rejects.toThrow();
  });

  it('applies a valid issue file and validate checks queue family consistency', async () => {
    const issuePath = join(temp, 'issue.json');
    await writeJson(issuePath, issuePayload(requestBody({ familyName: 'Queued Sans' })));
    const result = await applyCoverageRequests({
      issueFile: issuePath,
      now: '2026-12-17T10:00:00.000Z',
    });
    expect(result.status).toBe('applied');
    const ok = await validate();
    expect(ok.ok).toBe(true);

    await writeJson(join(temp, 'imports', 'coverage-requests.json'), {
      schemaVersion: 1,
      generatedAt: '2026-12-17T10:00:00.000Z',
      entries: [
        {
          id: 'creq_0123456789abcdef',
          familyName: 'Inter',
          normalizedName: 'inter',
          officialUrl: 'https://example.com/inter',
          licenseUrl: null,
          status: 'queued',
          knownFamilyId: null,
          requestCount: 1,
          issueNumbers: [9],
          firstRequestedAt: '2026-12-16T00:00:00.000Z',
          lastRequestedAt: '2026-12-16T00:00:00.000Z',
        },
      ],
    });
    const collision = await validate();
    expect(collision.ok).toBe(false);
    expect(
      collision.errors.some((error) =>
        error.includes('is queued but family fam_inter already exists'),
      ),
    ).toBe(true);
  });
});
