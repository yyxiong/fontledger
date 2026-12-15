import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { extractTechnicalProfile } from '../src/font-technical.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PYTHON = process.env.FONTTOOLS_PYTHON || '/tmp/ext14-fonttools-venv/bin/python';
const ORACLE_SCRIPT = join(ROOT, 'scripts', 'fonttools_oracle.py');
const CACHE_DIR = join(tmpdir(), 'fontledger-ext14-parity-cache');
const FIXTURE_PATH = join(ROOT, 'src', 'fixtures', 'font-technical-oracle-20.json');

const FIXTURE_IDS = [
  // ttf: variable (1/2 axes) and static
  'file_735957e9a82cc0c7',
  'file_c8f7d3198c429fa5',
  'file_a6c924ad573703c3',
  'file_14d790ffe1f6485b',
  'file_2491a12a6edb0b97',
  'file_b80ec359611cbbcf',
  'file_825644f938cbb17b',
  'file_aabb601b02857bf7',
  'file_537a53ff302308ef',
  'file_515e5b2de7571535',
  // otf: CFF static
  'file_c1259b9b9899a01a',
  'file_758c492381fb4632',
  'file_fd237bc927f0bedb',
  'file_607ddae47ee7e6c6',
  // woff2: static and variable
  'file_a87b19a3b00d9fd3',
  'file_6eb00b1b51f6596a',
  'file_61ecca8ac15deafb',
  'file_0f9d803d04f6ebba',
  // woff: variable
  'file_76821305e2e280ac',
  'file_78a8349e1f3e58e7',
];

interface StoredFile {
  id: string;
  filename: string;
  format: string;
  sourceUrl?: string;
  sha256: string | null;
}

const COMPARE_FIELDS = [
  'status',
  'unitsPerEm',
  'glyphCount',
  'xHeight',
  'capHeight',
  'ascender',
  'descender',
  'lineGap',
  'fsType',
  'tables',
  'features',
  'axes',
  'namedInstances',
] as const;

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function loadFixtureFiles(): Promise<StoredFile[]> {
  const dir = join(ROOT, 'datasets', 'files');
  const records = new Map<string, StoredFile>();
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.json')) continue;
    const record = JSON.parse(await readFile(join(dir, name), 'utf8')) as StoredFile;
    records.set(record.id, record);
  }
  const missing = FIXTURE_IDS.filter((id) => !records.has(id));
  if (missing.length > 0) throw new Error(`missing fixture file records: ${missing.join(', ')}`);
  return FIXTURE_IDS.map((id) => records.get(id)!);
}

async function fontBytes(record: StoredFile, refresh: boolean): Promise<Buffer> {
  const cachePath = join(CACHE_DIR, `${record.id}.font`);
  if (!refresh && existsSync(cachePath)) {
    const cached = await readFile(cachePath);
    if (!record.sha256 || sha256(cached) === record.sha256) return cached;
  }
  if (!record.sourceUrl) throw new Error(`${record.id}: missing sourceUrl`);
  const response = await fetch(record.sourceUrl, {
    headers: { 'user-agent': 'fontledger-parity-check' },
  });
  if (!response.ok) throw new Error(`${record.id}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (record.sha256 && sha256(bytes) !== record.sha256) {
    throw new Error(`${record.id}: hash mismatch (expected ${record.sha256}, got ${sha256(bytes)})`);
  }
  await writeFile(cachePath, bytes);
  return bytes;
}

function oracleProfile(fontPath: string): Record<string, unknown> {
  const result = spawnSync(PYTHON, [ORACLE_SCRIPT, fontPath], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(
      `Failed to launch fontTools oracle (${PYTHON}): ${result.error.message}. ` +
        'Set FONTTOOLS_PYTHON to a Python with fontTools[woff] installed.',
    );
  }
  if (result.status !== 0) {
    throw new Error(`fontTools oracle failed for ${fontPath}: ${result.stderr.trim()}`);
  }
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

function pick(profile: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of COMPARE_FIELDS) out[field] = profile[field];
  return out;
}

async function main(): Promise<void> {
  await mkdir(CACHE_DIR, { recursive: true });
  const refresh = process.argv.includes('--refresh');
  const writeFixture = process.argv.includes('--write-fixture');
  const records = await loadFixtureFiles();
  const comparisons: Array<{
    id: string;
    filename: string;
    format: string;
    sha256: string | null;
    oracle: Record<string, unknown>;
    differences: Array<{ field: string; fontkit: unknown; oracle: unknown }>;
  }> = [];

  for (const record of records) {
    const bytes = await fontBytes(record, refresh);
    const fontPath = join(CACHE_DIR, `${record.id}.font`);
    const fontkitProfile = pick(extractTechnicalProfile(bytes) as unknown as Record<string, unknown>);
    const oracle = oracleProfile(fontPath);
    const differences = COMPARE_FIELDS.flatMap((field) =>
      isDeepStrictEqual(fontkitProfile[field], oracle[field])
        ? []
        : [{ field, fontkit: fontkitProfile[field], oracle: oracle[field] }],
    );
    comparisons.push({
      id: record.id,
      filename: record.filename,
      format: record.format,
      sha256: record.sha256,
      oracle,
      differences,
    });
    const status = differences.length === 0 ? 'MATCH' : 'DIFF';
    console.log(`${status} ${record.id} ${record.filename}`);
    for (const diff of differences) {
      console.log(`  ${diff.field}:`);
      console.log(`    fontkit: ${JSON.stringify(diff.fontkit)}`);
      console.log(`    oracle : ${JSON.stringify(diff.oracle)}`);
    }
  }

  const failures = comparisons.filter((item) => item.differences.length > 0);
  if (writeFixture && failures.length === 0) {
    await mkdir(dirname(FIXTURE_PATH), { recursive: true });
    await writeFile(
      FIXTURE_PATH,
      `${JSON.stringify(
        {
          generatedWith: 'fontTools (temporary venv)',
          files: comparisons.map(({ id, filename, format, sha256, oracle }) => ({
            id,
            filename,
            format,
            sha256,
            oracle,
          })),
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    console.log(`fixture: ${FIXTURE_PATH}`);
  }
  console.log(
    `parity: ${comparisons.length - failures.length}/${comparisons.length} files matched, ${failures.reduce((sum, item) => sum + item.differences.length, 0)} field differences`,
  );
  if (failures.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
