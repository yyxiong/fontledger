import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { assertDataTag } from './release-tag.js';
import {
  LockfileSchema,
  type Lockfile,
  type LockfileDimension,
  type LockfileEvidence,
  type LockfileFile,
  type LockfileSource,
  type LockfileUse,
} from './lockfile-schema.js';
import type {
  Evidence,
  Family,
  FontFile,
  License,
  UsageRule,
  Version,
} from './types.js';
import { sha256, stableId, stableStringify, writeJson } from './util.js';

export const LOCKFILE_SCHEMA_VERSION = '1.0';
export const LOCKFILE_TOOL_NAME = 'fontledger-lockfile';
export const LOCKFILE_TOOL_VERSION = '0.1.0';
const DEFAULT_DATASET_PATH = join('dist', 'dataset.json');
const DEFAULT_DIMENSIONS: UsageRule['dimension'][] = ['commercial_website'];
const DEFAULT_BLOCKING_STATUSES: UsageRule['status'][] = ['unknown', 'conflicting', 'restricted'];
const ALL_DIMENSIONS: UsageRule['dimension'][] = [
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
];
const ALL_STATUSES: UsageRule['status'][] = [
  'allowed',
  'conditional',
  'restricted',
  'unknown',
  'conflicting',
];
const STATUS_RANK: Record<UsageRule['status'], number> = {
  allowed: 0,
  conditional: 1,
  restricted: 2,
  unknown: 3,
  conflicting: 4,
};

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.astro',
  '.output',
  'coverage',
  '.turbo',
  '.cache',
  '.fontledger-cache',
]);
const FONT_EXTENSIONS: Record<string, LockfileFile['format']> = {
  '.ttf': 'ttf',
  '.otf': 'otf',
  '.woff': 'woff',
  '.woff2': 'woff2',
  '.ttc': 'other',
};
const MAX_SCAN_FILES = 20_000;

export class LockfileInputError extends Error {
  readonly exitCode = 2;

  constructor(message: string) {
    super(message);
    this.name = 'LockfileInputError';
  }
}

function inputError(message: string): never {
  throw new LockfileInputError(message);
}

export interface DatasetBundle {
  schemaVersion: string;
  pipelineVersion: string;
  generatedAt: string;
  families: Family[];
  versions: Version[];
  files: FontFile[];
  licenses: License[];
  evidence: Evidence[];
  usageRules: UsageRule[];
}

interface LoadedDataset {
  bundle: DatasetBundle;
  sha256: string;
}

interface DatasetIndex {
  bundle: DatasetBundle;
  datasetSha256: string;
  familiesById: Map<string, Family>;
  familyByNorm: Map<string, Family>;
  versionsById: Map<string, Version>;
  versionsByFamily: Map<string, Version[]>;
  filesById: Map<string, FontFile>;
  filesByVersion: Map<string, FontFile[]>;
  filesBySha: Map<string, FontFile[]>;
  rulesByVersion: Map<string, UsageRule[]>;
  licensesById: Map<string, License>;
  evidenceById: Map<string, Evidence>;
}

interface LocalFont {
  absPath: string;
  relPath: string;
  filename: string;
  format: LockfileFile['format'];
  sha256: string;
  size: number;
  familyName: string | null;
  fontVersion: string | null;
}

interface CssBlock {
  relPath: string;
  absPath: string;
  family: string;
  weight?: string;
  style?: string;
  urls: string[];
  localFonts: LocalFont[];
}

interface PackageFont {
  name: string;
  packageName: string;
  packageVersion?: string;
}

export interface ScannedProject {
  projectDir: string;
  packageFonts: PackageFont[];
  cssBlocks: CssBlock[];
  localFonts: LocalFont[];
}

interface ResolvedInput {
  source: LockfileSource;
  inputName: string;
  family: Family | null;
  version: Version | null;
  resolution: LockfileUse['resolution'];
  localFonts: LocalFont[];
}

export interface GenerateLockfileOptions {
  projectDir: string;
  datasetPath?: string;
  release: string;
  dimensions?: string[];
  blockingStatuses?: string[];
  outputPath?: string;
}

export interface GeneratedLockfile {
  lockfile: Lockfile;
  exitCode: number;
}

export type DriftCode =
  | 'dataset_release_changed'
  | 'dataset_hash_changed'
  | 'dataset_schema_changed'
  | 'unresolved_usage'
  | 'family_missing'
  | 'family_changed'
  | 'version_missing'
  | 'version_changed'
  | 'verification_status_changed'
  | 'file_missing'
  | 'file_hash_changed'
  | 'file_changed'
  | 'file_added'
  | 'rule_missing'
  | 'status_changed'
  | 'blocking_status'
  | 'rule_changed'
  | 'conditions_changed'
  | 'license_changed'
  | 'evidence_changed';

export interface DriftFinding {
  id: string;
  code: DriftCode;
  severity: 'error' | 'warning';
  message: string;
  useId: string | null;
  useKey: string | null;
  family: string | null;
  dimension: string | null;
  locked: unknown;
  current: unknown;
}

export interface DriftSummary {
  usesChecked: number;
  errors: number;
  warnings: number;
  blocking: boolean;
  exitCode: 0 | 1;
}

export interface DriftReport {
  schemaVersion: '1.0';
  tool: { name: string; version: string };
  dataset: {
    locked: { release: string; sha256: string };
    current: {
      release: string | null;
      sha256: string;
      schemaVersion: string;
      pipelineVersion: string;
      generatedAt: string;
    };
  };
  failOn: 'error' | 'warning';
  summary: DriftSummary;
  findings: DriftFinding[];
}

export interface SarifLog {
  $schema: string;
  version: '2.1.0';
  runs: Array<{
    tool: {
      driver: {
        name: string;
        version: string;
        informationUri: string;
        rules: Array<{
          id: string;
          name: string;
          shortDescription: { text: string };
        }>;
      };
    };
    results: Array<{
      ruleId: DriftCode;
      level: 'error' | 'warning';
      message: { text: string };
      locations: Array<{
        physicalLocation: { artifactLocation: { uri: string } };
      }>;
      properties?: Record<string, unknown>;
    }>;
  }>;
}

export interface DriftLockfileOptions {
  lockfilePath: string;
  datasetPath?: string;
  currentRelease?: string;
  failOn?: 'error' | 'warning';
}

export interface DriftResult {
  report: DriftReport;
  sarif: SarifLog;
  exitCode: 0 | 1;
}

export function normalizeFontName(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function versionString(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const normalized = String(value)
    .trim()
    .toLowerCase()
    .replace(/^version\s*/, '')
    .trim();
  return normalized || null;
}

function toPosixPath(path: string): string {
  return path.split(sep).join('/');
}

function flagValue(args: string[], name: string): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === name) return args[index + 1];
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return undefined;
}

function parseList(values: string[]): string[] | undefined {
  const unique: string[] = [];
  for (const raw of values) {
    const value = raw.trim();
    if (!value) continue;
    if (!unique.includes(value)) unique.push(value);
  }
  return unique.length > 0 ? unique : undefined;
}

function parseDimensions(raw: string | undefined): UsageRule['dimension'][] {
  if (raw === undefined) return DEFAULT_DIMENSIONS;
  const values = parseList(raw.split(','));
  if (!values) inputError('--dimensions requires at least one usage dimension');
  for (const value of values) {
    if (!ALL_DIMENSIONS.includes(value as UsageRule['dimension'])) {
      inputError(`unknown usage dimension: ${value} (expected ${ALL_DIMENSIONS.join(', ')})`);
    }
  }
  return ALL_DIMENSIONS.filter((dimension) => values.includes(dimension));
}

function parseBlockingStatuses(raw: string | undefined): UsageRule['status'][] {
  if (raw === undefined) return DEFAULT_BLOCKING_STATUSES;
  const values = parseList(raw.split(','));
  if (!values) inputError('--block-on requires at least one status');
  for (const value of values) {
    if (!ALL_STATUSES.includes(value as UsageRule['status'])) {
      inputError(`unknown rule status: ${value} (expected ${ALL_STATUSES.join(', ')})`);
    }
  }
  return ALL_STATUSES.filter((status) => values.includes(status));
}

function parseRelease(raw: string | undefined, flag: string): string {
  if (!raw) inputError(`${flag} is required; lockfiles must pin an explicit data-vX.Y.Z release (latest is not allowed)`);
  try {
    return assertDataTag(raw);
  } catch (error) {
    return inputError(error instanceof Error ? error.message : String(error));
  }
}

async function loadDataset(datasetPath: string): Promise<LoadedDataset> {
  let raw: Buffer;
  try {
    raw = await readFile(datasetPath);
  } catch (error) {
    inputError(`cannot read dataset ${datasetPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch (error) {
    inputError(`dataset ${datasetPath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object') inputError(`dataset ${datasetPath} must be a JSON object`);
  const bundle = parsed as Partial<DatasetBundle>;
  for (const key of ['families', 'versions', 'files', 'licenses', 'evidence', 'usageRules'] as const) {
    if (!Array.isArray(bundle[key])) inputError(`dataset ${datasetPath} is missing array "${key}"`);
  }
  for (const key of ['schemaVersion', 'pipelineVersion', 'generatedAt'] as const) {
    if (typeof bundle[key] !== 'string' || !bundle[key]) inputError(`dataset ${datasetPath} is missing "${key}"`);
  }
  return {
    bundle: bundle as DatasetBundle,
    sha256: sha256(raw),
  };
}

function buildDatasetIndex(bundle: DatasetBundle, datasetSha256: string): DatasetIndex {
  const familiesById = new Map<string, Family>();
  const familyByNorm = new Map<string, Family>();
  const versionsById = new Map<string, Version>();
  const versionsByFamily = new Map<string, Version[]>();
  const filesById = new Map<string, FontFile>();
  const filesByVersion = new Map<string, FontFile[]>();
  const filesBySha = new Map<string, FontFile[]>();
  const rulesByVersion = new Map<string, UsageRule[]>();
  const licensesById = new Map<string, License>();
  const evidenceById = new Map<string, Evidence>();

  const addToMap = <T>(map: Map<string, T[]>, key: string, value: T) => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };

  for (const family of [...bundle.families].sort((a, b) => a.id.localeCompare(b.id))) {
    familiesById.set(family.id, family);
    for (const candidate of [family.normalizedName, family.name, ...(family.aliases ?? [])]) {
      const key = normalizeFontName(candidate);
      if (key && !familyByNorm.has(key)) familyByNorm.set(key, family);
    }
  }
  for (const version of [...bundle.versions].sort((a, b) => a.id.localeCompare(b.id))) {
    versionsById.set(version.id, version);
    addToMap(versionsByFamily, version.fontFamilyId, version);
  }
  for (const file of [...bundle.files].sort((a, b) => a.id.localeCompare(b.id))) {
    filesById.set(file.id, file);
    addToMap(filesByVersion, file.fontVersionId, file);
    if (file.sha256) addToMap(filesBySha, file.sha256, file);
  }
  for (const rule of [...bundle.usageRules].sort((a, b) => a.id.localeCompare(b.id))) {
    addToMap(rulesByVersion, rule.fontVersionId, rule);
  }
  for (const license of bundle.licenses) licensesById.set(license.id, license);
  for (const evidence of bundle.evidence) evidenceById.set(evidence.id, evidence);

  return {
    bundle,
    datasetSha256,
    familiesById,
    familyByNorm,
    versionsById,
    versionsByFamily,
    filesById,
    filesByVersion,
    filesBySha,
    rulesByVersion,
    licensesById,
    evidenceById,
  };
}

async function readFontMetadata(
  filePath: string,
): Promise<{ familyName: string | null; version: string | null }> {
  const mod = (await import('fontkit')) as unknown as {
    default?: { openSync?: (path: string) => unknown };
    openSync?: (path: string) => unknown;
  };
  const openSync = mod.default?.openSync ?? mod.openSync;
  if (!openSync) throw new Error('fontkit.openSync unavailable');
  const font = openSync(filePath) as Record<string, unknown>;
  const nameTable = font.name as { getDebugName?: (id: number) => string | undefined } | undefined;
  const rawFamily = (font.familyName as string | undefined) ?? nameTable?.getDebugName?.(1) ?? null;
  const rawVersion =
    (font.fontRevision as number | string | undefined) ??
    nameTable?.getDebugName?.(5) ??
    null;
  return {
    familyName:
      typeof rawFamily === 'string' && rawFamily.trim() ? rawFamily.trim() : null,
    version: rawVersion === null || rawVersion === undefined ? null : String(rawVersion).trim(),
  };
}

async function scanLocalFont(absPath: string, relPath: string, format: LockfileFile['format']): Promise<LocalFont> {
  const bytes = await readFile(absPath);
  let familyName: string | null = null;
  let fontVersion: string | null = null;
  try {
    const metadata = await readFontMetadata(absPath);
    familyName = metadata.familyName;
    fontVersion = metadata.version;
  } catch {
    // Unreadable/unsupported binaries still get pinned by SHA256; metadata is optional.
  }
  return {
    absPath,
    relPath: toPosixPath(relPath),
    filename: basename(absPath),
    format,
    sha256: sha256(bytes),
    size: bytes.byteLength,
    familyName,
    fontVersion,
  };
}

function parseFontFaceBlocks(text: string): Array<{
  family: string;
  weight?: string;
  style?: string;
  urls: string[];
}> {
  const cleaned = text.replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks: Array<{ family: string; weight?: string; style?: string; urls: string[] }> = [];
  for (const match of cleaned.matchAll(/@font-face\s*\{([\s\S]*?)\}/gi)) {
    const body = match[1];
    const familyMatch = body.match(/\bfont-family\s*:\s*([^;]+)/i);
    const family = familyMatch?.[1]
      .split(',')[0]
      .trim()
      .replace(/^['"]|['"]$/g, '')
      .trim();
    if (!family) continue;
    const src = body.match(/\bsrc\s*:\s*([^;}]+)/i)?.[1] ?? '';
    const urls: string[] = [];
    for (const urlMatch of src.matchAll(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^)]+))\s*\)/gi)) {
      const url = (urlMatch[1] ?? urlMatch[2] ?? urlMatch[3] ?? '').trim();
      if (url && !/^data:/i.test(url)) urls.push(url);
    }
    const weight = body.match(/\bfont-weight\s*:\s*([^;]+)/i)?.[1].trim() || undefined;
    const style = body.match(/\bfont-style\s*:\s*([^;]+)/i)?.[1].trim() || undefined;
    blocks.push({ family, weight, style, urls });
  }
  return blocks;
}

function resolveCssLocalFont(
  url: string,
  cssAbsPath: string,
  projectDir: string,
  localByAbs: Map<string, LocalFont>,
): LocalFont | undefined {
  const raw = url.trim().replace(/^['"]|['"]$/g, '').split(/[?#]/)[0];
  if (!raw || /^(data:|https?:|\/\/)/i.test(raw)) return undefined;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  const candidates: string[] = [];
  if (decoded.startsWith('/')) {
    candidates.push(resolve(projectDir, decoded.slice(1)));
    candidates.push(resolve(projectDir, 'public', decoded.slice(1)));
  } else {
    candidates.push(resolve(dirname(cssAbsPath), decoded));
    candidates.push(resolve(projectDir, decoded));
  }
  for (const candidate of candidates) {
    const found = localByAbs.get(candidate);
    if (found) return found;
  }
  return undefined;
}

export async function scanProject(projectDirInput: string): Promise<ScannedProject> {
  const projectDir = resolve(projectDirInput);
  const cssPaths: string[] = [];
  const fontPaths: Array<{ absPath: string; format: LockfileFile['format'] }> = [];
  let seenFiles = 0;

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      inputError(`cannot read project directory ${dir}: ${error instanceof Error ? error.message : String(error)}`);
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = extname(entry.name).toLowerCase();
      if (ext === '.css') {
        cssPaths.push(fullPath);
      } else if (FONT_EXTENSIONS[ext]) {
        fontPaths.push({ absPath: fullPath, format: FONT_EXTENSIONS[ext] });
      }
      seenFiles++;
      if (seenFiles > MAX_SCAN_FILES) {
        inputError(`project scan exceeded ${MAX_SCAN_FILES} files; point --project at a smaller directory`);
      }
    }
  };
  await walk(projectDir);

  const packageFonts: PackageFont[] = [];
  try {
    const pkg = JSON.parse(await readFile(join(projectDir, 'package.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    const deps: Record<string, string> = {};
    for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const group = pkg[key];
      if (group && typeof group === 'object') {
        for (const [name, version] of Object.entries(group as Record<string, unknown>)) {
          if (typeof version === 'string') deps[name] = version;
        }
      }
    }
    for (const packageName of Object.keys(deps).sort()) {
      const match =
        packageName.match(/^@fontsource\/(.+)$/) ??
        packageName.match(/^@fontsource-variable\/(.+)$/);
      if (!match) continue;
      packageFonts.push({
        name: match[1],
        packageName,
        packageVersion: deps[packageName],
      });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      inputError(`cannot parse package.json: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const localFonts: LocalFont[] = [];
  for (const fontPath of fontPaths.sort((a, b) => a.absPath.localeCompare(b.absPath))) {
    const relPath = relative(projectDir, fontPath.absPath);
    localFonts.push(await scanLocalFont(fontPath.absPath, relPath, fontPath.format));
  }
  const localByAbs = new Map(localFonts.map((font) => [font.absPath, font]));

  const cssBlocks: CssBlock[] = [];
  for (const cssPath of cssPaths.sort()) {
    const relPath = toPosixPath(relative(projectDir, cssPath));
    const text = await readFile(cssPath, 'utf8');
    for (const block of parseFontFaceBlocks(text)) {
      const localFontsForBlock: LocalFont[] = [];
      const seen = new Set<string>();
      for (const url of block.urls) {
        const found = resolveCssLocalFont(url, cssPath, projectDir, localByAbs);
        if (found && !seen.has(found.absPath)) {
          seen.add(found.absPath);
          localFontsForBlock.push(found);
        }
      }
      cssBlocks.push({ relPath, absPath: cssPath, ...block, localFonts: localFontsForBlock });
    }
  }
  cssBlocks.sort(
    (a, b) =>
      a.relPath.localeCompare(b.relPath) ||
      a.family.localeCompare(b.family) ||
      (a.weight ?? '').localeCompare(b.weight ?? '') ||
      (a.style ?? '').localeCompare(b.style ?? '') ||
      a.urls.join('|').localeCompare(b.urls.join('|')),
  );

  return { projectDir, packageFonts, cssBlocks, localFonts };
}

function matchFamily(index: DatasetIndex, name: string | null | undefined): Family | undefined {
  if (!name) return undefined;
  const key = normalizeFontName(name);
  return key ? index.familyByNorm.get(key) : undefined;
}

function resolveVersion(
  index: DatasetIndex,
  family: Family,
  hints: { sha256s?: string[]; fontVersion?: string | null },
): { version: Version | null; method: 'file_sha256' | 'family_name' | 'ambiguous_version' } {
  const versions = index.versionsByFamily.get(family.id) ?? [];
  const shaSet = new Set((hints.sha256s ?? []).filter(Boolean));
  if (shaSet.size > 0) {
    const matches = versions.filter((version) =>
      (index.filesByVersion.get(version.id) ?? []).some(
        (file) => file.sha256 !== null && shaSet.has(file.sha256),
      ),
    );
    if (matches.length === 1) return { version: matches[0], method: 'file_sha256' };
    if (matches.length > 1) return { version: null, method: 'ambiguous_version' };
  }
  const hint = versionString(hints.fontVersion);
  if (hint) {
    const matches = versions.filter((version) => versionString(version.version) === hint);
    if (matches.length === 1) return { version: matches[0], method: 'family_name' };
    if (matches.length > 1) return { version: null, method: 'ambiguous_version' };
  }
  if (versions.length === 1) return { version: versions[0], method: 'family_name' };
  return { version: null, method: 'ambiguous_version' };
}

function resolveByFileSha(
  index: DatasetIndex,
  shaList: string[],
  familyHint?: Family,
): { family: Family; version: Version; file: FontFile } | null {
  const matches: Array<{ family: Family; version: Version; file: FontFile }> = [];
  for (const sha of shaList) {
    for (const file of index.filesBySha.get(sha) ?? []) {
      const version = index.versionsById.get(file.fontVersionId);
      const family = version ? index.familiesById.get(version.fontFamilyId) : undefined;
      if (!version || !family) continue;
      if (familyHint && family.id !== familyHint.id) continue;
      if (!matches.some((entry) => entry.version.id === version.id)) {
        matches.push({ family, version, file });
      }
    }
    if (matches.length > 1) return null;
  }
  return matches.length === 1 ? matches[0] : null;
}

function metaVersionHint(localFonts: LocalFont[]): string | null {
  const values = [
    ...new Set(
      localFonts
        .map((font) => versionString(font.fontVersion))
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  return values.length === 1 ? values[0] : null;
}

function resolveInputs(index: DatasetIndex, scanned: ScannedProject): ResolvedInput[] {
  const inputs: ResolvedInput[] = [];

  for (const packageFont of scanned.packageFonts) {
    const family = matchFamily(index, packageFont.name) ?? null;
    const resolved = family ? resolveVersion(index, family, {}) : null;
    const version = resolved?.version ?? null;
    const resolution = family && version ? 'family_name' : family ? 'ambiguous_version' : 'unmatched';
    const source: LockfileSource = {
      kind: 'package.json',
      path: 'package.json',
      locator: packageFont.packageName,
      packageName: packageFont.packageName,
      ...(packageFont.packageVersion ? { packageVersion: packageFont.packageVersion } : {}),
    };
    inputs.push({
      source,
      inputName: packageFont.name,
      family,
      version,
      resolution,
      localFonts: [],
    });
  }

  for (const block of scanned.cssBlocks) {
    const cssFamily = matchFamily(index, block.family) ?? null;
    const localFamily = matchFamily(
      index,
      block.localFonts.find((font) => font.familyName)?.familyName ?? null,
    ) ?? null;
    const exactFileMatch = resolveByFileSha(
      index,
      block.localFonts.map((font) => font.sha256),
      cssFamily ?? undefined,
    ) ?? resolveByFileSha(index, block.localFonts.map((font) => font.sha256));
    let family: Family | null = null;
    let version: Version | null = null;
    let resolution: ResolvedInput['resolution'] = 'unmatched';
    if (exactFileMatch) {
      family = exactFileMatch.family;
      version = exactFileMatch.version;
      resolution = 'file_sha256';
    } else {
      family = cssFamily ?? localFamily;
      if (family) {
        const resolved = resolveVersion(index, family, {
          sha256s: block.localFonts.map((font) => font.sha256),
          fontVersion: metaVersionHint(block.localFonts),
        });
        version = resolved.version;
        resolution = version ? resolved.method : 'ambiguous_version';
      }
    }
    const source: LockfileSource = {
      kind: 'css-font-face',
      path: block.relPath,
      locator: `@font-face ${block.family}`,
      ...(block.weight ? { weight: block.weight } : {}),
      ...(block.style ? { style: block.style } : {}),
      ...(block.urls.length > 0 ? { urls: [...block.urls].sort() } : {}),
    };
    inputs.push({
      source,
      inputName: block.family,
      family,
      version,
      resolution,
      localFonts: block.localFonts,
    });
  }

  for (const localFont of scanned.localFonts) {
    const exactFileMatch = resolveByFileSha(index, [localFont.sha256]);
    let family: Family | null = null;
    let version: Version | null = null;
    let resolution: ResolvedInput['resolution'] = 'unmatched';
    if (exactFileMatch) {
      family = exactFileMatch.family;
      version = exactFileMatch.version;
      resolution = 'file_sha256';
    } else {
      family = matchFamily(index, localFont.familyName) ?? null;
      if (family) {
        const resolved = resolveVersion(index, family, {
          sha256s: [localFont.sha256],
          fontVersion: localFont.fontVersion,
        });
        version = resolved.version;
        resolution = version ? resolved.method : 'ambiguous_version';
      }
    }
    const source: LockfileSource = {
      kind: 'local-file',
      path: localFont.relPath,
      locator: localFont.relPath,
      sha256: localFont.sha256,
    };
    inputs.push({
      source,
      inputName: localFont.familyName ?? localFont.filename,
      family,
      version,
      resolution,
      localFonts: [localFont],
    });
  }

  return inputs;
}

function groupKeyFor(input: ResolvedInput): string {
  if (input.family && input.version) return `family:${input.family.id}:${input.version.id}`;
  if (input.family) return `family:${input.family.id}:ambiguous`;
  const normalized = normalizeFontName(input.inputName);
  if (normalized) return `unmatched:${normalized}`;
  const sha = input.localFonts[0]?.sha256;
  return sha ? `unmatched-file:${sha}` : `unmatched:${input.inputName}`;
}

function sourceSortKey(source: LockfileSource): string {
  return [
    source.kind,
    source.path,
    source.locator,
    source.packageName ?? '',
    source.packageVersion ?? '',
    source.weight ?? '',
    source.style ?? '',
    (source.urls ?? []).join(','),
    source.sha256 ?? '',
  ].join('\u0000');
}

function dedupeSources(sources: LockfileSource[]): LockfileSource[] {
  const seen = new Map<string, LockfileSource>();
  for (const source of sources) {
    const key = stableStringify(source);
    if (!seen.has(key)) seen.set(key, source);
  }
  return [...seen.values()].sort((a, b) => sourceSortKey(a).localeCompare(sourceSortKey(b)));
}

function fileSortKey(file: LockfileFile): string {
  return [file.origin, file.path ?? '', file.filename, file.sha256, file.fileId ?? ''].join('\u0000');
}

function dedupeFiles(files: LockfileFile[]): LockfileFile[] {
  const seen = new Map<string, LockfileFile>();
  for (const file of files) {
    const key = stableStringify(file);
    if (!seen.has(key)) seen.set(key, file);
  }
  return [...seen.values()].sort((a, b) => fileSortKey(a).localeCompare(fileSortKey(b)));
}

function datasetFilesForVersion(index: DatasetIndex, version: Version): LockfileFile[] {
  return (index.filesByVersion.get(version.id) ?? [])
    .filter((file): file is FontFile & { sha256: string } => Boolean(file.sha256))
    .map((file) => ({
      sha256: file.sha256,
      origin: 'dataset' as const,
      filename: file.filename,
      format: file.format,
      ...(file.fileSize !== null ? { size: file.fileSize } : {}),
      ...(file.sourceUrl ? { sourceUrl: file.sourceUrl } : {}),
      fileId: file.id,
    }));
}

function projectFilesForInputs(
  index: DatasetIndex,
  version: Version | null,
  localFonts: LocalFont[],
): LockfileFile[] {
  const versionFiles = version ? index.filesByVersion.get(version.id) ?? [] : [];
  const fileBySha = new Map(
    versionFiles
      .filter((file): file is FontFile & { sha256: string } => Boolean(file.sha256))
      .map((file) => [file.sha256, file]),
  );
  const files: LockfileFile[] = [];
  for (const font of localFonts) {
    const matched = fileBySha.get(font.sha256);
    files.push({
      sha256: font.sha256,
      origin: 'project',
      filename: font.filename,
      format: font.format,
      size: font.size,
      path: font.relPath,
      ...(matched ? { matchedDatasetFileId: matched.id } : {}),
    });
  }
  return files;
}

function ruleForDimension(
  index: DatasetIndex,
  versionId: string,
  dimension: UsageRule['dimension'],
  datasetFileIds: Set<string>,
): UsageRule | null {
  const rules = (index.rulesByVersion.get(versionId) ?? []).filter(
    (rule) => rule.dimension === dimension,
  );
  const fileRule = rules.find(
    (rule) => rule.fontFileId !== undefined && datasetFileIds.has(rule.fontFileId),
  );
  if (fileRule) return fileRule;
  return rules.find((rule) => rule.fontFileId === undefined) ?? null;
}

function resolveEvidence(index: DatasetIndex, ids: string[]): {
  evidenceIds: string[];
  evidence: LockfileEvidence[];
} {
  const sortedIds = [...new Set(ids)].sort();
  const evidence: LockfileEvidence[] = [];
  for (const id of sortedIds) {
    const record = index.evidenceById.get(id);
    if (!record) inputError(`dataset evidence ${id} referenced by a usage rule is missing`);
    evidence.push({
      id: record.id,
      sourceId: record.sourceId,
      sourceType: record.sourceType,
      sourceUrl: record.sourceUrl,
      ...(record.finalUrl ? { finalUrl: record.finalUrl } : {}),
      ...(record.sourceRevision ? { sourceRevision: record.sourceRevision } : {}),
      contentHash: record.contentHash,
      retrievedAt: record.retrievedAt,
      verifiedAt: record.verifiedAt,
      verificationStatus: record.verificationStatus,
    });
  }
  return { evidenceIds: sortedIds, evidence };
}

function lockedDimensionFromRule(
  index: DatasetIndex,
  rule: UsageRule,
  dimension: UsageRule['dimension'],
): LockfileDimension {
  const license = index.licensesById.get(rule.licenseId);
  if (!license) inputError(`dataset license ${rule.licenseId} referenced by rule ${rule.id} is missing`);
  const { evidenceIds, evidence } = resolveEvidence(index, rule.evidenceIds);
  return {
    dimension,
    status: rule.status,
    ruleId: rule.id,
    ruleVersion: rule.ruleVersion,
    reviewedAt: rule.reviewedAt,
    conditions: [...rule.conditions],
    evidenceIds,
    evidence,
    license: {
      id: license.id,
      canonicalName: license.canonicalName,
      spdxId: license.spdxId,
      ...(license.licenseRef ? { licenseRef: license.licenseRef } : {}),
      category: license.category,
      redistributionPolicy: license.redistributionPolicy,
    },
  };
}

function missingDimension(
  dimension: UsageRule['dimension'],
  reason: string,
): LockfileDimension {
  return {
    dimension,
    status: 'unknown',
    ruleId: null,
    ruleVersion: null,
    reviewedAt: null,
    reason,
    conditions: [],
    evidenceIds: [],
    evidence: [],
    license: null,
  };
}

function buildDimensions(
  index: DatasetIndex,
  version: Version | null,
  resolution: LockfileUse['resolution'],
  dimensions: UsageRule['dimension'][],
  datasetFileIds: Set<string>,
): LockfileDimension[] {
  if (!version) {
    const reason = resolution === 'ambiguous_version' ? 'ambiguous_version' : 'family_not_found';
    return dimensions.map((dimension) => missingDimension(dimension, reason));
  }
  return dimensions.map((dimension) => {
    const rule = ruleForDimension(index, version.id, dimension, datasetFileIds);
    if (!rule) return missingDimension(dimension, 'rule_missing');
    return lockedDimensionFromRule(index, rule, dimension);
  });
}

function overallStatus(dimensions: LockfileDimension[]): UsageRule['status'] {
  if (dimensions.length === 0) return 'unknown';
  return dimensions.reduce<UsageRule['status']>(
    (worst, dimension) =>
      STATUS_RANK[dimension.status] > STATUS_RANK[worst] ? dimension.status : worst,
    'allowed',
  );
}

function buildUse(
  index: DatasetIndex,
  key: string,
  inputs: ResolvedInput[],
  policy: Lockfile['policy'],
): LockfileUse {
  const resolved = inputs.find((input) => input.family && input.version);
  const anyFamily = inputs.find((input) => input.family)?.family ?? null;
  const family = resolved?.family ?? anyFamily;
  const version = resolved?.version ?? null;
  let resolution: LockfileUse['resolution'];
  if (family && version) {
    resolution = inputs.some((input) => input.resolution === 'file_sha256')
      ? 'file_sha256'
      : 'family_name';
  } else if (family) {
    resolution = 'ambiguous_version';
  } else {
    resolution = 'unmatched';
  }

  const localFonts = inputs.flatMap((input) => input.localFonts);
  const datasetFiles = version ? datasetFilesForVersion(index, version) : [];
  const projectFiles = projectFilesForInputs(index, version, localFonts);
  const files = dedupeFiles([...datasetFiles, ...projectFiles]);
  const datasetFileIds = new Set(
    files
      .map((file) => (file.origin === 'dataset' ? file.fileId : file.matchedDatasetFileId))
      .filter((id): id is string => Boolean(id)),
  );
  const dimensions = buildDimensions(
    index,
    version,
    resolution,
    policy.dimensions,
    datasetFileIds,
  );
  const status = overallStatus(dimensions);
  const blockingReasons: string[] = [];
  if (!family || !version) {
    blockingReasons.push(
      resolution === 'ambiguous_version' ? 'ambiguous_version' : 'unmatched_family',
    );
  }
  for (const dimension of dimensions) {
    if (policy.blockingStatuses.includes(dimension.status)) {
      blockingReasons.push(`dimension:${dimension.dimension}:${dimension.status}`);
    }
  }
  const inputNames = [...new Set(inputs.map((input) => input.inputName).filter(Boolean))].sort();
  if (inputNames.length === 0) inputNames.push(family?.name ?? key);

  return {
    id: stableId('use', [key]),
    key,
    inputNames,
    resolution,
    status,
    blocking: blockingReasons.length > 0,
    blockingReasons: [...new Set(blockingReasons)].sort(),
    family: family
      ? {
          id: family.id,
          name: family.name,
          normalizedName: family.normalizedName,
          ...(family.tier ? { tier: family.tier } : {}),
        }
      : null,
    version: version
      ? {
          id: version.id,
          version: version.version,
          ...(version.repositoryCommit !== undefined
            ? { repositoryCommit: version.repositoryCommit }
            : {}),
          verificationStatus: version.verificationStatus,
          ...(version.releasedAt ? { releasedAt: version.releasedAt } : {}),
          ...(version.commitDate ? { commitDate: version.commitDate } : {}),
        }
      : null,
    sources: dedupeSources(inputs.map((input) => input.source)),
    files,
    dimensions,
  };
}

function summarizeUses(uses: LockfileUse[]): Lockfile['summary'] {
  const statuses: Lockfile['summary']['statuses'] = {
    allowed: 0,
    conditional: 0,
    restricted: 0,
    unknown: 0,
    conflicting: 0,
  };
  let resolved = 0;
  let unresolved = 0;
  let blocking = 0;
  for (const use of uses) {
    statuses[use.status] += 1;
    if (use.resolution === 'file_sha256' || use.resolution === 'family_name') resolved += 1;
    else unresolved += 1;
    if (use.blocking) blocking += 1;
  }
  return {
    uses: uses.length,
    resolved,
    unresolved,
    blocking,
    statuses,
  };
}

export async function generateLockfile(
  options: GenerateLockfileOptions,
): Promise<GeneratedLockfile> {
  const projectDir = resolve(options.projectDir);
  const datasetPath = resolve(options.datasetPath ?? join(process.cwd(), DEFAULT_DATASET_PATH));
  let release: string;
  try {
    release = assertDataTag(options.release);
  } catch (error) {
    inputError(error instanceof Error ? error.message : String(error));
  }
  const dimensions = options.dimensions ?? DEFAULT_DIMENSIONS;
  for (const dimension of dimensions) {
    if (!ALL_DIMENSIONS.includes(dimension as UsageRule['dimension'])) {
      inputError(`unknown usage dimension: ${dimension}`);
    }
  }
  const dimensionSet = new Set<string>(dimensions);
  const policyDimensions = ALL_DIMENSIONS.filter((dimension) => dimensionSet.has(dimension));
  if (policyDimensions.length === 0) inputError('at least one usage dimension is required');
  const blockingStatuses = options.blockingStatuses ?? DEFAULT_BLOCKING_STATUSES;
  for (const status of blockingStatuses) {
    if (!ALL_STATUSES.includes(status as UsageRule['status'])) {
      inputError(`unknown rule status: ${status}`);
    }
  }
  const blockingSet = new Set<string>(blockingStatuses);
  const policyBlocking = ALL_STATUSES.filter((status) => blockingSet.has(status));
  const policy: Lockfile['policy'] = {
    dimensions: policyDimensions,
    blockingStatuses: policyBlocking,
  };

  const { bundle, sha256: datasetSha256 } = await loadDataset(datasetPath);
  const index = buildDatasetIndex(bundle, datasetSha256);
  const scanned = await scanProject(projectDir);
  const inputs = resolveInputs(index, scanned);
  const grouped = new Map<string, ResolvedInput[]>();
  for (const input of inputs) {
    const key = groupKeyFor(input);
    const existing = grouped.get(key);
    if (existing) existing.push(input);
    else grouped.set(key, [input]);
  }
  const uses = [...grouped.entries()]
    .map(([key, group]) => buildUse(index, key, group, policy))
    .sort((a, b) => a.key.localeCompare(b.key));

  const lockfile: Lockfile = {
    schemaVersion: LOCKFILE_SCHEMA_VERSION,
    dataset: {
      release,
      sha256: datasetSha256,
      schemaVersion: bundle.schemaVersion,
      pipelineVersion: bundle.pipelineVersion,
      generatedAt: bundle.generatedAt,
    },
    policy,
    uses,
    summary: summarizeUses(uses),
  };
  const parsed = LockfileSchema.safeParse(lockfile);
  if (!parsed.success) {
    inputError(`generated lockfile failed schema validation: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  }
  if (options.outputPath) await writeJson(resolve(options.outputPath), lockfile);
  return {
    lockfile: parsed.data,
    exitCode: lockfile.summary.blocking > 0 ? 1 : 0,
  };
}

async function readLockfile(path: string): Promise<Lockfile> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    inputError(`cannot read lockfile ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    inputError(`lockfile ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = LockfileSchema.safeParse(json);
  if (!parsed.success) {
    inputError(
      `lockfile ${path} failed schema validation: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}

function evidenceFingerprint(evidence: LockfileEvidence[]): unknown[] {
  return [...evidence]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((item) => ({
      id: item.id,
      contentHash: item.contentHash,
      sourceUrl: item.sourceUrl,
      sourceRevision: item.sourceRevision ?? null,
      verificationStatus: item.verificationStatus,
    }));
}

function sameJson(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

const DRIFT_RULES: Record<DriftCode, string> = {
  dataset_release_changed: 'Current dataset release differs from the release pinned in font-license.lock.json.',
  dataset_hash_changed: 'Current dataset content hash differs from the hash pinned in font-license.lock.json.',
  dataset_schema_changed: 'Current dataset schema or pipeline version differs from the pinned metadata.',
  unresolved_usage: 'A locked font input was not resolved to a dataset family/version and remains blocking.',
  family_missing: 'A locked font family is missing from the current dataset.',
  family_changed: 'A locked font family name or normalized name changed in the current dataset.',
  version_missing: 'A locked font version is missing from the current dataset.',
  version_changed: 'Locked font version metadata changed in the current dataset.',
  verification_status_changed: 'The verification status of a locked version changed.',
  file_missing: 'A locked dataset font file is missing from the locked version.',
  file_hash_changed: 'A locked dataset font file SHA256 changed.',
  file_changed: 'A locked dataset font file name or metadata changed.',
  file_added: 'The current dataset version has a font file not present in the lockfile.',
  rule_missing: 'The current dataset has no usage rule for a locked dimension.',
  status_changed: 'The usage-rule status changed for a locked usage dimension.',
  blocking_status: 'A locked usage dimension is currently in a blocking status.',
  rule_changed: 'Usage-rule identity, version, or review metadata changed.',
  conditions_changed: 'Usage-rule conditions changed.',
  license_changed: 'The license bound to a locked usage rule changed.',
  evidence_changed: 'Rule evidence changed (ids, content hashes, URLs, or verification status).',
};

function driftFinding(
  code: DriftCode,
  severity: 'error' | 'warning',
  message: string,
  use: Pick<LockfileUse, 'id' | 'key' | 'family' | 'sources'> | null,
  dimension: string | null,
  locked: unknown,
  current: unknown,
  idSuffix?: string,
): DriftFinding {
  const idParts = [use ? use.id : 'dataset', code];
  if (dimension) idParts.push(dimension);
  if (idSuffix) idParts.push(idSuffix);
  return {
    id: idParts.join(':'),
    code,
    severity,
    message,
    useId: use?.id ?? null,
    useKey: use?.key ?? null,
    family: use?.family?.name ?? null,
    dimension,
    locked,
    current,
  };
}

function sortDriftFindings(findings: DriftFinding[]): DriftFinding[] {
  const seen = new Set<string>();
  const unique: DriftFinding[] = [];
  for (const finding of findings) {
    if (seen.has(finding.id)) continue;
    seen.add(finding.id);
    unique.push(finding);
  }
  return unique;
}

export async function driftLockfile(options: DriftLockfileOptions): Promise<DriftResult> {
  const lockfilePath = resolve(options.lockfilePath);
  const datasetPath = resolve(options.datasetPath ?? join(process.cwd(), DEFAULT_DATASET_PATH));
  const lock = await readLockfile(lockfilePath);
  let currentRelease: string | null = null;
  if (options.currentRelease) {
    try {
      currentRelease = assertDataTag(options.currentRelease);
    } catch (error) {
      inputError(error instanceof Error ? error.message : String(error));
    }
  }
  const failOn = options.failOn ?? 'error';
  if (failOn !== 'error' && failOn !== 'warning') inputError(`invalid --fail-on: ${failOn}`);

  const { bundle, sha256: currentDatasetSha256 } = await loadDataset(datasetPath);
  const index = buildDatasetIndex(bundle, currentDatasetSha256);
  const findings: DriftFinding[] = [];

  if (currentRelease && currentRelease !== lock.dataset.release) {
    findings.push(
      driftFinding(
        'dataset_release_changed',
        'warning',
        `Locked dataset release ${lock.dataset.release} differs from current release ${currentRelease}.`,
        null,
        null,
        { release: lock.dataset.release },
        { release: currentRelease },
      ),
    );
  }
  if (lock.dataset.sha256 !== currentDatasetSha256) {
    const sameRelease = currentRelease !== null && currentRelease === lock.dataset.release;
    findings.push(
      driftFinding(
        'dataset_hash_changed',
        sameRelease ? 'error' : 'warning',
        `Locked dataset sha256 ${lock.dataset.sha256.slice(0, 12)} differs from current ${currentDatasetSha256.slice(0, 12)}.`,
        null,
        null,
        { sha256: lock.dataset.sha256 },
        { sha256: currentDatasetSha256 },
      ),
    );
  }
  if (
    lock.dataset.schemaVersion !== bundle.schemaVersion ||
    lock.dataset.pipelineVersion !== bundle.pipelineVersion
  ) {
    findings.push(
      driftFinding(
        'dataset_schema_changed',
        'warning',
        `Dataset schema/pipeline version changed from ${lock.dataset.schemaVersion}/${lock.dataset.pipelineVersion} to ${bundle.schemaVersion}/${bundle.pipelineVersion}.`,
        null,
        null,
        {
          schemaVersion: lock.dataset.schemaVersion,
          pipelineVersion: lock.dataset.pipelineVersion,
        },
        { schemaVersion: bundle.schemaVersion, pipelineVersion: bundle.pipelineVersion },
      ),
    );
  }

  const sortedUses = [...lock.uses].sort((a, b) => a.key.localeCompare(b.key));
  for (const use of sortedUses) {
    if (
      !use.family ||
      !use.version ||
      (use.resolution !== 'file_sha256' && use.resolution !== 'family_name')
    ) {
      findings.push(
        driftFinding(
          'unresolved_usage',
          'error',
          `Locked input "${use.inputNames.join(', ')}" could not be resolved (${use.resolution}); blocking until fixed and the lockfile regenerated.`,
          use,
          null,
          { resolution: use.resolution, blockingReasons: use.blockingReasons },
          null,
        ),
      );
      continue;
    }

    const family = index.familiesById.get(use.family.id);
    if (!family) {
      findings.push(
        driftFinding(
          'family_missing',
          'error',
          `Locked family ${use.family.name} (${use.family.id}) is missing from the current dataset.`,
          use,
          null,
          { id: use.family.id, name: use.family.name },
          null,
        ),
      );
      continue;
    }
    if (family.name !== use.family.name || family.normalizedName !== use.family.normalizedName) {
      findings.push(
        driftFinding(
          'family_changed',
          'warning',
          `Family ${use.family.name} metadata changed in the current dataset.`,
          use,
          null,
          { name: use.family.name, normalizedName: use.family.normalizedName },
          { name: family.name, normalizedName: family.normalizedName },
        ),
      );
    }

    const currentVersion = index.versionsById.get(use.version.id);
    if (!currentVersion || currentVersion.fontFamilyId !== family.id) {
      findings.push(
        driftFinding(
          'version_missing',
          'error',
          `Locked version ${use.version.id} of ${use.family.name} is missing from the current dataset.`,
          use,
          null,
          { id: use.version.id, version: use.version.version },
          null,
        ),
      );
      continue;
    }

    const versionChangedFields: string[] = [];
    if ((currentVersion.version ?? null) !== (use.version.version ?? null)) versionChangedFields.push('version');
    if ((currentVersion.repositoryCommit ?? null) !== (use.version.repositoryCommit ?? null)) {
      versionChangedFields.push('repositoryCommit');
    }
    if (versionChangedFields.length > 0) {
      findings.push(
        driftFinding(
          'version_changed',
          'error',
          `Locked version metadata changed (${versionChangedFields.join(', ')}).`,
          use,
          null,
          {
            version: use.version.version,
            repositoryCommit: use.version.repositoryCommit ?? null,
          },
          {
            version: currentVersion.version ?? null,
            repositoryCommit: currentVersion.repositoryCommit ?? null,
          },
        ),
      );
    }
    if (currentVersion.verificationStatus !== use.version.verificationStatus) {
      const severity =
        currentVersion.verificationStatus === 'conflicting' ||
        currentVersion.verificationStatus === 'deprecated'
          ? 'error'
          : 'warning';
      findings.push(
        driftFinding(
          'verification_status_changed',
          severity,
          `Version verification status changed from ${use.version.verificationStatus} to ${currentVersion.verificationStatus}.`,
          use,
          null,
          { verificationStatus: use.version.verificationStatus },
          { verificationStatus: currentVersion.verificationStatus },
        ),
      );
    }

    const currentFiles = index.filesByVersion.get(currentVersion.id) ?? [];
    const currentFilesById = new Map(currentFiles.map((file) => [file.id, file]));
    const referencedFileIds = new Set<string>();
    for (const lockedFile of use.files) {
      const fileId =
        lockedFile.origin === 'dataset' ? lockedFile.fileId : lockedFile.matchedDatasetFileId;
      if (!fileId || referencedFileIds.has(fileId)) continue;
      referencedFileIds.add(fileId);
      const currentFile = currentFilesById.get(fileId);
      if (!currentFile) {
        findings.push(
          driftFinding(
            'file_missing',
            'error',
            `Locked file ${lockedFile.filename} (${fileId}) is missing from version ${use.version.id}.`,
            use,
            null,
            { fileId, sha256: lockedFile.sha256, filename: lockedFile.filename },
            null,
            fileId,
          ),
        );
        continue;
      }
      if ((currentFile.sha256 ?? null) !== lockedFile.sha256) {
        findings.push(
          driftFinding(
            'file_hash_changed',
            'error',
            `SHA256 for file ${lockedFile.filename} changed from ${lockedFile.sha256.slice(0, 12)} to ${String(currentFile.sha256 ?? '').slice(0, 12) || 'null'}.`,
            use,
            null,
            { fileId, sha256: lockedFile.sha256 },
            { fileId, sha256: currentFile.sha256 ?? null },
            fileId,
          ),
        );
      }
      if (currentFile.filename !== lockedFile.filename) {
        findings.push(
          driftFinding(
            'file_changed',
            'warning',
            `File ${fileId} filename changed from ${lockedFile.filename} to ${currentFile.filename}.`,
            use,
            null,
            { fileId, filename: lockedFile.filename },
            { fileId, filename: currentFile.filename },
            fileId,
          ),
        );
      }
    }
    for (const currentFile of [...currentFiles].sort((a, b) => a.id.localeCompare(b.id))) {
      if (referencedFileIds.has(currentFile.id)) continue;
      findings.push(
        driftFinding(
          'file_added',
          'warning',
          `Current version ${use.version.id} includes file ${currentFile.filename} (${currentFile.id}) not pinned in the lockfile.`,
          use,
          null,
          null,
          {
            fileId: currentFile.id,
            filename: currentFile.filename,
            sha256: currentFile.sha256 ?? null,
          },
          currentFile.id,
        ),
      );
    }

    const datasetFileIds = new Set(
      use.files
        .map((file) => (file.origin === 'dataset' ? file.fileId : file.matchedDatasetFileId))
        .filter((id): id is string => Boolean(id)),
    );
    for (const lockedDim of use.dimensions) {
      const dimension = lockedDim.dimension;
      const currentRule = ruleForDimension(index, currentVersion.id, dimension, datasetFileIds);
      if (!currentRule) {
        findings.push(
          driftFinding(
            'rule_missing',
            'error',
            `Current dataset has no ${dimension} rule for ${use.family.name} version ${currentVersion.id}.`,
            use,
            dimension,
            { ruleId: lockedDim.ruleId, status: lockedDim.status },
            { status: 'unknown' },
          ),
        );
        continue;
      }
      const currentLocked = lockedDimensionFromRule(index, currentRule, dimension);
      if (currentLocked.status !== lockedDim.status) {
        const currentBlocking = lock.policy.blockingStatuses.includes(currentLocked.status);
        const severity =
          currentBlocking || STATUS_RANK[currentLocked.status] > STATUS_RANK[lockedDim.status]
            ? 'error'
            : 'warning';
        findings.push(
          driftFinding(
            'status_changed',
            severity,
            `Usage status for ${dimension} changed from ${lockedDim.status} to ${currentLocked.status}.`,
            use,
            dimension,
            { status: lockedDim.status },
            { status: currentLocked.status },
          ),
        );
      }
      if (lock.policy.blockingStatuses.includes(currentLocked.status)) {
        findings.push(
          driftFinding(
            'blocking_status',
            'error',
            `${dimension} is currently ${currentLocked.status}, which is blocking by lockfile policy.`,
            use,
            dimension,
            { status: lockedDim.status },
            { status: currentLocked.status },
          ),
        );
      }
      if (!sameJson(currentLocked.conditions, lockedDim.conditions)) {
        findings.push(
          driftFinding(
            'conditions_changed',
            'warning',
            `Conditions for ${dimension} changed.`,
            use,
            dimension,
            { conditions: lockedDim.conditions },
            { conditions: currentLocked.conditions },
          ),
        );
      }
      if (
        currentRule.id !== lockedDim.ruleId ||
        currentRule.ruleVersion !== lockedDim.ruleVersion ||
        (currentRule.reviewedAt ?? null) !== lockedDim.reviewedAt
      ) {
        findings.push(
          driftFinding(
            'rule_changed',
            'warning',
            `Usage rule metadata for ${dimension} changed.`,
            use,
            dimension,
            {
              ruleId: lockedDim.ruleId,
              ruleVersion: lockedDim.ruleVersion,
              reviewedAt: lockedDim.reviewedAt,
            },
            {
              ruleId: currentRule.id,
              ruleVersion: currentRule.ruleVersion,
              reviewedAt: currentRule.reviewedAt,
            },
          ),
        );
      }
      if (!sameJson(currentLocked.license, lockedDim.license)) {
        findings.push(
          driftFinding(
            'license_changed',
            'error',
            `License for ${dimension} changed.`,
            use,
            dimension,
            { license: lockedDim.license },
            { license: currentLocked.license },
          ),
        );
      }
      if (!sameJson(evidenceFingerprint(currentLocked.evidence), evidenceFingerprint(lockedDim.evidence))) {
        findings.push(
          driftFinding(
            'evidence_changed',
            'error',
            `Evidence for ${dimension} changed.`,
            use,
            dimension,
            { evidence: evidenceFingerprint(lockedDim.evidence) },
            { evidence: evidenceFingerprint(currentLocked.evidence) },
          ),
        );
      }
    }
  }

  const finalFindings = sortDriftFindings(findings);
  const errors = finalFindings.filter((finding) => finding.severity === 'error').length;
  const warnings = finalFindings.filter((finding) => finding.severity === 'warning').length;
  const exitCode: 0 | 1 = errors > 0 || (failOn === 'warning' && warnings > 0) ? 1 : 0;
  const report: DriftReport = {
    schemaVersion: '1.0',
    tool: { name: LOCKFILE_TOOL_NAME, version: LOCKFILE_TOOL_VERSION },
    dataset: {
      locked: { release: lock.dataset.release, sha256: lock.dataset.sha256 },
      current: {
        release: currentRelease,
        sha256: currentDatasetSha256,
        schemaVersion: bundle.schemaVersion,
        pipelineVersion: bundle.pipelineVersion,
        generatedAt: bundle.generatedAt,
      },
    },
    failOn,
    summary: {
      usesChecked: sortedUses.length,
      errors,
      warnings,
      blocking: exitCode === 1,
      exitCode,
    },
    findings: finalFindings,
  };
  return {
    report,
    sarif: buildSarif(report, lockfilePath),
    exitCode,
  };
}

function buildSarif(report: DriftReport, lockfilePath: string): SarifLog {
  const uri = toPosixPath(lockfilePath);
  const rules = (Object.keys(DRIFT_RULES) as DriftCode[])
    .sort()
    .map((code) => ({
      id: code,
      name: code,
      shortDescription: { text: DRIFT_RULES[code] },
    }));
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: LOCKFILE_TOOL_NAME,
            version: LOCKFILE_TOOL_VERSION,
            informationUri: 'https://github.com/yyxiong/fontledger',
            rules,
          },
        },
        results: report.findings.map((finding) => ({
          ruleId: finding.code,
          level: finding.severity,
          message: { text: finding.message },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri },
              },
            },
          ],
          properties: {
            useId: finding.useId,
            useKey: finding.useKey,
            family: finding.family,
            dimension: finding.dimension,
            locked: finding.locked,
            current: finding.current,
          },
        })),
      },
    ],
  };
}

function formatGenerateSummary(lockfile: Lockfile, outputPath: string): string {
  const { summary } = lockfile;
  return `lockfile: wrote ${outputPath} · ${lockfile.dataset.release} · ${summary.uses} use(s), ${summary.resolved} resolved, ${summary.blocking} blocking`;
}

function formatDriftSummary(report: DriftReport): string {
  const status = report.summary.exitCode === 0 ? 'OK' : 'BLOCKING';
  const mode = `fail-on=${report.failOn}`;
  return `lockfile drift: ${status} · ${report.summary.usesChecked} use(s) checked · ${report.summary.errors} error(s), ${report.summary.warnings} warning(s) · ${mode}`;
}

function printFindings(report: DriftReport): void {
  for (const finding of report.findings) {
    const location = [finding.family, finding.dimension].filter(Boolean).join(' / ');
    console.log(
      `  [${finding.severity}] ${finding.code}${location ? ` (${location})` : ''}: ${finding.message}`,
    );
  }
}

export async function lockfileCommand(args: string[]): Promise<number> {
  const [subcommand, ...rest] = args;
  if (subcommand === 'generate') {
    const projectDir = resolve(flagValue(rest, '--project') ?? process.cwd());
    const datasetPath = resolve(
      flagValue(rest, '--dataset') ?? join(process.cwd(), DEFAULT_DATASET_PATH),
    );
    const release = parseRelease(flagValue(rest, '--release'), '--release');
    const outputPath = resolve(
      flagValue(rest, '--out') ?? join(projectDir, 'font-license.lock.json'),
    );
    const dimensions = parseDimensions(flagValue(rest, '--dimensions'));
    const blockingStatuses = parseBlockingStatuses(flagValue(rest, '--block-on'));
    const result = await generateLockfile({
      projectDir,
      datasetPath,
      release,
      dimensions,
      blockingStatuses,
      outputPath,
    });
    console.log(formatGenerateSummary(result.lockfile, outputPath));
    if (result.lockfile.uses.some((use) => use.blocking)) {
      for (const use of result.lockfile.uses.filter((item) => item.blocking)) {
        console.log(
          `  blocking: ${use.family?.name ?? use.inputNames.join(', ')} · ${use.blockingReasons.join(', ')}`,
        );
      }
    }
    return result.exitCode;
  }
  if (subcommand === 'drift') {
    const lockfilePath = resolve(
      flagValue(rest, '--lock') ?? flagValue(rest, '--lockfile') ?? 'font-license.lock.json',
    );
    const datasetPath = resolve(
      flagValue(rest, '--dataset') ?? join(process.cwd(), DEFAULT_DATASET_PATH),
    );
    const rawRelease = flagValue(rest, '--release');
    const currentRelease = rawRelease ? parseRelease(rawRelease, '--release') : undefined;
    const rawFailOn = flagValue(rest, '--fail-on') ?? 'error';
    if (rawFailOn !== 'error' && rawFailOn !== 'warning') {
      inputError(`invalid --fail-on: ${rawFailOn} (expected error or warning)`);
    }
    const jsonPath = flagValue(rest, '--json');
    const sarifPath = flagValue(rest, '--sarif');
    const result = await driftLockfile({
      lockfilePath,
      datasetPath,
      currentRelease,
      failOn: rawFailOn,
    });
    if (jsonPath) await writeJson(resolve(jsonPath), result.report);
    if (sarifPath) await writeJson(resolve(sarifPath), result.sarif);
    console.log(formatDriftSummary(result.report));
    if (result.report.findings.length > 0) printFindings(result.report);
    if (jsonPath) console.log(`  json: ${resolve(jsonPath)}`);
    if (sarifPath) console.log(`  sarif: ${resolve(sarifPath)}`);
    return result.exitCode;
  }
  return inputError(
    'usage: lockfile generate --project <dir> --release <data-vX.Y.Z> [--dataset <dataset.json>] [--out <file>] [--dimensions a,b] [--block-on unknown,conflicting]\n' +
      '       lockfile drift --lock <font-license.lock.json> --release <data-vX.Y.Z> [--dataset <dataset.json>] [--json <file>] [--sarif <file>] [--fail-on error|warning]',
  );
}
