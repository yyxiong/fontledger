import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { resolveDataTag } from '../src/release-tag.js';

const ROOT = resolve(process.cwd());
const dryRun = process.argv.includes('--dry-run');

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
}

function lines(value: string): string[] {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

const tags = lines(git(['tag', '--list', 'data-v*']));
const tagFlag = process.argv.find((arg) => arg.startsWith('--tag='))?.slice('--tag='.length);
const explicitTag = process.env.RELEASE_TAG ?? tagFlag;
const tag = resolveDataTag(tags, explicitTag);
const tagExists = tags.includes(tag);

function releaseExists(value: string): boolean {
  try {
    execFileSync('gh', ['release', 'view', value], { cwd: ROOT, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

if (!dryRun && releaseExists(tag)) throw new Error(`GitHub release already exists: ${tag}`);

const sha = process.env.GITHUB_SHA || git(['rev-parse', 'HEAD']);
const manifest = readJson(join(ROOT, 'datasets', 'manifest.json'));
const sumsPath = join(ROOT, 'dist', 'SHA256SUMS');
if (!existsSync(sumsPath)) throw new Error('dist/SHA256SUMS is missing; run npm run release first');
const sums = readFileSync(sumsPath, 'utf8').trim();

let correctionFiles: string[] = [];
try {
  correctionFiles = lines(git(['diff', '--name-only', 'HEAD^', 'HEAD', '--', 'datasets/corrections'])).filter(
    (file) => file.endsWith('.json'),
  );
} catch {
  correctionFiles = [];
}

const corrections = correctionFiles
  .map((file) => {
    try {
      return readJson(join(ROOT, file));
    } catch {
      return null;
    }
  })
  .filter((item): item is Record<string, unknown> => Boolean(item));

const records = manifest.records && typeof manifest.records === 'object'
  ? (manifest.records as Record<string, number>)
  : {};
const metrics = manifest.metrics && typeof manifest.metrics === 'object'
  ? (manifest.metrics as Record<string, number | null>)
  : {};

const notes = [
  `# ${tag}`,
  '',
  `Dataset hash: \`${String(manifest.datasetHash ?? 'unknown')}\``,
  '',
  '## Records',
  '',
  ...Object.entries(records).map(([key, value]) => `- ${key}: ${value}`),
  '',
  '## Metrics',
  '',
  ...Object.entries(metrics).map(([key, value]) => `- ${key}: ${value ?? 'null'}`),
  '',
  '## Community corrections',
  '',
  ...(corrections.length
    ? corrections.map(
        (item) =>
          `- [#${String(item.issueNumber)}](${String(item.issueUrl)}) — ${String(item.familyId)} — ${String(item.sourceUrl)} (sha256 \`${String(item.contentHash).slice(0, 12)}\`)`,
      )
    : ['- none']),
  '',
  '## Checksums',
  '',
  '```text',
  sums,
  '```',
  '',
  'Community-submitted evidence is append-only and not independently verified; review the linked issues and PR before relying on it.',
  '',
].join('\n');

const notesPath = join(process.env.RUNNER_TEMP || tmpdir(), `${tag}-notes.md`);
mkdirSync(dirname(notesPath), { recursive: true });
writeFileSync(notesPath, notes, 'utf8');

console.log(`release: ${tag} at ${sha}`);
console.log(notes);
if (dryRun) {
  console.log(`dry-run: notes written to ${notesPath}; no release created`);
  process.exit(0);
}

const createArgs = ['release', 'create', tag, '--title', tag, '--notes-file', notesPath];
if (tagExists) createArgs.push('--verify-tag');
else createArgs.push('--target', sha);
execFileSync('gh', createArgs, { cwd: ROOT, stdio: 'inherit' });
execFileSync(
  'gh',
  [
    'release',
    'upload',
    tag,
    'dist/dataset.json',
    'dist/freshness.json',
    'dist/history.json',
    'dist/SHA256SUMS',
    '--clobber',
  ],
  { cwd: ROOT, stdio: 'inherit' },
);
console.log(`release: uploaded assets for ${tag}`);
