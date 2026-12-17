import { join } from 'node:path';
import { loadCollection } from './commands.js';
import { isPublicHttpsUrl } from './public-url.js';
import { CoverageRequestsRecord } from './schema.js';
import type { Alias, CoverageRequestEntry, CoverageRequests, Family } from './types.js';
import { getDataDir, readJson, readJsonSafe, stableId, stableStringify, writeJson } from './util.js';

export interface CoverageRequestIssue {
  number: number;
  url: string;
  title: string;
  body: string;
  labels: string[];
  createdAt: string;
}

export interface ParsedCoverageRequest {
  issueNumber: number;
  issueUrl: string;
  requestedAt: string;
  familyName: string;
  normalizedName: string;
  officialUrl: string;
  licenseUrl: string | null;
}

export interface CoverageRequestResultEntry {
  issueNumber: number;
  entryId: string;
  familyName: string;
  normalizedName: string;
  status: CoverageRequestEntry['status'];
  knownFamilyId: string | null;
  requestCount: number;
}

export interface CoverageRequestResult {
  status: 'applied' | 'unchanged' | 'rejected';
  dryRun: boolean;
  processedIssueNumbers: number[];
  entriesTotal: number;
  entries: CoverageRequestResultEntry[];
  warnings: string[];
  reason?: string;
}

export interface ApplyCoverageRequestsOptions {
  issueFile: string;
  dryRun?: boolean;
  reportPath?: string;
  now?: string;
}

const MAX_BODY_BYTES = 64 * 1024;
const MAX_FAMILY_NAME_CHARS = 120;
const MAX_URL_CHARS = 2048;
const PUBLIC_LABEL = 'coverage-request';

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function cleanValue(value: string): string {
  let text = value.replace(/\r\n/g, '\n').trim();
  if (!text || /^_?no response_?$/i.test(text)) return '';
  text = text.replace(/^`+|`+$/g, '').replace(/^<+|>+$/g, '').trim();
  const markdownLink = text.match(/^\[[^\]]*\]\((https:\/\/[^)\s]+)\)$/);
  if (markdownLink) text = markdownLink[1];
  return text;
}

function normalizeHeading(value: string): string {
  return value
    .toLowerCase()
    .replace(/[()[\]{}:：,.;\-–—]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitIssueSections(body: string): Map<string, string> {
  const sections = new Map<string, string>();
  const normalized = body.replace(/\r\n/g, '\n');
  const heading = /^#{2,3}\s+(.+?)\s*$/gm;
  const matches = [...normalized.matchAll(heading)];
  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i];
    const start = (match.index ?? 0) + match[0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index ?? normalized.length : normalized.length;
    sections.set(normalizeHeading(match[1]), cleanValue(normalized.slice(start, end)));
  }
  return sections;
}

function section(sections: Map<string, string>, prefix: string): string {
  for (const [key, value] of sections) {
    if (key === prefix || key.startsWith(`${prefix} `)) return value;
  }
  return '';
}

export function normalizeRequestName(value: string): string {
  return String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function parsePublicUrl(value: string, field: string): string {
  if (!value) throw new Error(`${field} is required`);
  if (value.length > MAX_URL_CHARS) throw new Error(`${field} is too long`);
  if (!isPublicHttpsUrl(value)) {
    throw new Error(`${field} must be a public credential-free HTTPS URL`);
  }
  return new URL(value).toString();
}

function parseLabels(raw: Record<string, unknown>): string[] {
  if (!Array.isArray(raw.labels)) return [];
  return raw.labels
    .map((label) => {
      if (typeof label === 'string') return label.trim().toLowerCase();
      if (isObject(label) && typeof label.name === 'string') return label.name.trim().toLowerCase();
      return '';
    })
    .filter(Boolean);
}

function parseIssueEnvelope(raw: unknown): CoverageRequestIssue {
  if (!isObject(raw)) throw new Error('issue payload must be a JSON object');
  const number = raw.number;
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) {
    throw new Error('issue payload is missing a valid number');
  }
  const urlValue = stringValue(raw.url) || stringValue(raw.html_url);
  const url = parsePublicUrl(urlValue, 'issue url');
  const body = stringValue(raw.body);
  if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) {
    throw new Error('issue body is too large');
  }
  const labels = parseLabels(raw);
  if (!labels.includes(PUBLIC_LABEL)) {
    throw new Error(`issue is missing the ${PUBLIC_LABEL} label`);
  }
  const createdAt = stringValue(raw.createdAt) || stringValue(raw.created_at);
  if (!createdAt || !Number.isFinite(Date.parse(createdAt))) {
    throw new Error('issue payload is missing a valid createdAt timestamp');
  }
  return {
    number,
    url,
    title: stringValue(raw.title),
    body,
    labels,
    createdAt,
  };
}

function parseFamilyName(value: string): string {
  const name = value.replace(/\s+/g, ' ').trim();
  if (!name) throw new Error('family-name is required');
  if (name.length > MAX_FAMILY_NAME_CHARS) throw new Error('family-name is too long');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new Error('family-name contains control characters');
  if (name.includes('://') || /[<>]/.test(name)) {
    throw new Error('family-name must be a font family name, not a URL or markup');
  }
  if (!/[\p{L}\p{N}]/u.test(name)) throw new Error('family-name must contain letters or digits');
  return name;
}

export function parseCoverageRequestIssue(raw: unknown): ParsedCoverageRequest {
  const issue = parseIssueEnvelope(raw);
  const sections = splitIssueSections(issue.body);
  const familyName = parseFamilyName(section(sections, 'family name'));
  const officialUrl = parsePublicUrl(section(sections, 'official url'), 'official-url');
  const licenseValue = section(sections, 'official license url');
  const licenseUrl = licenseValue
    ? parsePublicUrl(licenseValue, 'official-license-url')
    : null;
  const confirmation = section(sections, 'confirmation');
  if (!/(?:^|\n)\s*-\s*\[[xX]\]/.test(confirmation)) {
    throw new Error('confirmation checkbox must be checked');
  }
  return {
    issueNumber: issue.number,
    issueUrl: issue.url,
    requestedAt: issue.createdAt,
    familyName,
    normalizedName: normalizeRequestName(familyName),
    officialUrl,
    licenseUrl,
  };
}

export async function readCoverageRequestIssues(path: string): Promise<ParsedCoverageRequest[]> {
  const raw = await readJson<unknown>(path);
  const list = Array.isArray(raw) ? raw : [raw];
  if (list.length === 0) throw new Error('issue file contains no issues');
  const parsed = list.map(parseCoverageRequestIssue);
  const seen = new Set<number>();
  for (const issue of parsed) {
    if (seen.has(issue.issueNumber)) {
      throw new Error(`duplicate issue number ${issue.issueNumber} in input`);
    }
    seen.add(issue.issueNumber);
  }
  return parsed;
}

async function loadFamilyLookup(): Promise<Map<string, string>> {
  const families = (await loadCollection<Family>('families')).sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  const lookup = new Map<string, string>();
  const byName = new Map<string, string>();
  for (const family of families) {
    const nameKey = normalizeRequestName(family.name);
    if (nameKey && !byName.has(nameKey)) byName.set(nameKey, family.id);
    for (const value of [family.name, family.normalizedName, ...family.aliases]) {
      const key = normalizeRequestName(value);
      if (key && !lookup.has(key)) lookup.set(key, family.id);
    }
  }
  const aliases = await readJsonSafe<Alias[]>(join(getDataDir(), 'aliases.json'));
  for (const alias of aliases ?? []) {
    const familyId = byName.get(normalizeRequestName(alias.family));
    const key = normalizeRequestName(alias.alias);
    if (familyId && key && !lookup.has(key)) lookup.set(key, familyId);
  }
  return lookup;
}

async function loadExistingQueue(): Promise<CoverageRequests | null> {
  const path = join(getDataDir(), 'imports', 'coverage-requests.json');
  let raw: unknown;
  try {
    raw = await readJson(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const parsed = CoverageRequestsRecord.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `coverage-requests.json schema error: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  }
  return parsed.data;
}

export async function updateCoverageRequests(
  parsedIssues: ParsedCoverageRequest[],
  options: { dryRun?: boolean; now?: string } = {},
): Promise<CoverageRequestResult> {
  const now = options.now ?? new Date().toISOString();
  const existing = await loadExistingQueue();
  const previousEntries = existing?.entries ?? [];
  const entries: CoverageRequestEntry[] = previousEntries.map((entry) => ({
    ...entry,
    issueNumbers: [...entry.issueNumbers],
  }));

  const inputNumbers = new Set(parsedIssues.map((issue) => issue.issueNumber));
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    const remaining = entry.issueNumbers.filter((number) => !inputNumbers.has(number));
    if (remaining.length === 0) {
      entries.splice(index, 1);
      continue;
    }
    if (remaining.length !== entry.issueNumbers.length) {
      entry.issueNumbers = remaining;
      entry.requestCount = remaining.length;
    }
  }

  const sortedIssues = [...parsedIssues].sort(
    (a, b) =>
      Date.parse(a.requestedAt) - Date.parse(b.requestedAt) ||
      a.issueNumber - b.issueNumber,
  );
  const groups = new Map<string, ParsedCoverageRequest[]>();
  for (const issue of sortedIssues) {
    const group = groups.get(issue.normalizedName);
    if (group) group.push(issue);
    else groups.set(issue.normalizedName, [issue]);
  }
  for (const [normalizedName, issues] of groups) {
    const latest = issues[issues.length - 1];
    let entry = entries.find((item) => item.normalizedName === normalizedName);
    if (!entry) {
      entry = {
        id: stableId('creq', [normalizedName]),
        familyName: latest.familyName,
        normalizedName,
        officialUrl: latest.officialUrl,
        licenseUrl: latest.licenseUrl,
        status: 'queued',
        knownFamilyId: null,
        requestCount: 0,
        issueNumbers: [],
        firstRequestedAt: latest.requestedAt,
        lastRequestedAt: latest.requestedAt,
      };
      entries.push(entry);
    }
    const previousLast = entry.lastRequestedAt;
    entry.issueNumbers = [...new Set([...entry.issueNumbers, ...issues.map((issue) => issue.issueNumber)])].sort(
      (a, b) => a - b,
    );
    entry.requestCount = entry.issueNumbers.length;
    for (const issue of issues) {
      if (Date.parse(issue.requestedAt) < Date.parse(entry.firstRequestedAt)) {
        entry.firstRequestedAt = issue.requestedAt;
      }
      if (Date.parse(issue.requestedAt) > Date.parse(entry.lastRequestedAt)) {
        entry.lastRequestedAt = issue.requestedAt;
      }
    }
    if (!Number.isFinite(Date.parse(previousLast)) || Date.parse(latest.requestedAt) >= Date.parse(previousLast)) {
      entry.familyName = latest.familyName;
      entry.officialUrl = latest.officialUrl;
      entry.licenseUrl = latest.licenseUrl;
    }
  }

  const familyLookup = await loadFamilyLookup();
  for (const entry of entries) {
    const knownFamilyId = familyLookup.get(entry.normalizedName) ?? null;
    entry.knownFamilyId = knownFamilyId;
    entry.status = knownFamilyId ? 'already_covered' : 'queued';
  }
  entries.sort(
    (a, b) =>
      b.requestCount - a.requestCount || a.normalizedName.localeCompare(b.normalizedName),
  );

  const entriesChanged =
    !existing || stableStringify(previousEntries) !== stableStringify(entries);
  const nextQueue: CoverageRequests = {
    schemaVersion: 1,
    generatedAt: entriesChanged ? now : existing?.generatedAt ?? now,
    entries,
  };
  const parsed = CoverageRequestsRecord.safeParse(nextQueue);
  if (!parsed.success) {
    throw new Error(
      `coverage request update produced invalid queue: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
    );
  }
  const queueChanged =
    !existing || stableStringify(existing) !== stableStringify(parsed.data);
  if (queueChanged && !options.dryRun) {
    await writeJson(join(getDataDir(), 'imports', 'coverage-requests.json'), parsed.data);
  }

  const resultEntries: CoverageRequestResultEntry[] = parsedIssues
    .map((issue) => {
      const entry = parsed.data.entries.find((item) =>
        item.issueNumbers.includes(issue.issueNumber),
      );
      if (!entry) throw new Error(`issue ${issue.issueNumber} missing from coverage queue`);
      return {
        issueNumber: issue.issueNumber,
        entryId: entry.id,
        familyName: entry.familyName,
        normalizedName: entry.normalizedName,
        status: entry.status,
        knownFamilyId: entry.knownFamilyId,
        requestCount: entry.requestCount,
      };
    })
    .sort((a, b) => a.issueNumber - b.issueNumber);
  return {
    status: queueChanged ? 'applied' : 'unchanged',
    dryRun: Boolean(options.dryRun),
    processedIssueNumbers: resultEntries.map((entry) => entry.issueNumber),
    entriesTotal: parsed.data.entries.length,
    entries: resultEntries,
    warnings: resultEntries
      .filter((entry) => entry.status === 'already_covered')
      .map(
        (entry) =>
          `${entry.familyName} is already covered by ${entry.knownFamilyId}; request recorded for prioritization only.`,
      ),
  };
}

export async function applyCoverageRequests(
  options: ApplyCoverageRequestsOptions,
): Promise<CoverageRequestResult> {
  const writeReport = (result: CoverageRequestResult) =>
    options.reportPath ? writeJson(options.reportPath, result) : Promise.resolve();
  let parsed: ParsedCoverageRequest[];
  try {
    parsed = await readCoverageRequestIssues(options.issueFile);
  } catch (error) {
    const result: CoverageRequestResult = {
      status: 'rejected',
      dryRun: Boolean(options.dryRun),
      processedIssueNumbers: [],
      entriesTotal: 0,
      entries: [],
      warnings: [],
      reason: error instanceof Error ? error.message : String(error),
    };
    await writeReport(result);
    return result;
  }
  try {
    const result = await updateCoverageRequests(parsed, {
      dryRun: options.dryRun,
      now: options.now,
    });
    await writeReport(result);
    return result;
  } catch (error) {
    const result: CoverageRequestResult = {
      status: 'rejected',
      dryRun: Boolean(options.dryRun),
      processedIssueNumbers: [],
      entriesTotal: 0,
      entries: [],
      warnings: [],
      reason: error instanceof Error ? error.message : String(error),
    };
    await writeReport(result);
    return result;
  }
}
