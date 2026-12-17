import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { metrics, normalize, validate } from './commands.js';
import type { Version } from './types.js';
import { getDataDir, setDataDir, sha256, writeJson } from './util.js';

export interface GoldenCaseInput {
  sourceId: string;
  name: string;
  expectedLicense: string;
  repositoryCommit: string;
  licenseTexts: string[];
  conflict?: { type: string; note: string };
}

export interface GoldenCaseExpect {
  verificationStatus?: string;
  ruleVersion?: string;
  ruleStatus?: Record<string, string>;
  ruleStatusAll?: string;
  validateRejected?: boolean;
  validateErrorIncludes?: string;
  // 冲突样例：版本 conflict.type 必须匹配，且每条规则 conditions 包含指定片段。
  conflictType?: string;
  ruleConditionsInclude?: string[];
  license?: { spdxId?: string | null; licenseRef?: string };
}

export interface GoldenCase {
  id: string;
  description: string;
  input: GoldenCaseInput;
  expect: GoldenCaseExpect;
}

interface CaseResult {
  caseId: string;
  ok: boolean;
  failures: string[];
}

const CASES_DIR = resolve(process.cwd(), 'evaluation', 'cases');

export async function loadCases(dir = CASES_DIR): Promise<GoldenCase[]> {
  let files: string[];
  try {
    files = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return [];
  }
  const cases: GoldenCase[] = [];
  for (const file of files) {
    cases.push(JSON.parse(await readFile(join(dir, file), 'utf8')) as GoldenCase);
  }
  return cases;
}

async function runCase(testCase: GoldenCase, temp: string): Promise<CaseResult> {
  const failures: string[] = [];
  const original = getDataDir();
  try {
    setDataDir(temp);
    await writeJson(join(temp, 'manifest.json'), {
      schemaVersion: '1.0',
      pipelineVersion: '0.1.0',
      lastCleanedAt: null,
      sourcesPinned: 0,
      records: {},
    });
    const evidenceIds: string[] = [];
    for (const text of testCase.input.licenseTexts) {
      const hash = sha256(text);
      const id = `ev_${hash.slice(0, 24)}`;
      await writeJson(join(temp, 'evidence', `${id}.json`), {
        id,
        sourceId: testCase.input.sourceId,
        sourceType: 'license_file',
        sourceUrl: `https://example.com/eval/${testCase.input.sourceId}/${hash.slice(0, 8)}.txt`,
        contentHash: hash,
        retrievedAt: '2026-12-03T00:00:00.000Z',
        verifiedAt: null,
        verificationStatus: 'community_submitted',
        textStorage: 'external_only',
        rights: 'third-party-original',
      });
      evidenceIds.push(id);
    }
    await writeJson(join(temp, 'sources.json'), [
      {
        id: testCase.input.sourceId,
        name: testCase.input.name,
        type: 'official_repository',
        licenseUrl: `https://example.com/eval/${testCase.input.sourceId}/OFL.txt`,
        tags: [],
      },
    ]);
    await writeJson(join(temp, 'imports', 'candidates.json'), [
      {
        id: `cand_${testCase.input.sourceId}`,
        sourceId: testCase.input.sourceId,
        name: testCase.input.name,
        licenseUrl: `https://example.com/eval/${testCase.input.sourceId}/OFL.txt`,
        version: null,
        repositoryCommit: testCase.input.repositoryCommit,
        expectedLicense: testCase.input.expectedLicense,
        tags: [],
        discoveredAt: '2026-12-03T00:00:00.000Z',
        ...(evidenceIds.length > 0 ? { evidenceIds } : {}),
        ...(testCase.input.conflict ? { conflict: testCase.input.conflict } : {}),
      },
    ]);

    await normalize();

    const versions = await readCollection<Version>(temp, 'versions');
    const rules = await readCollection<Record<string, unknown>>(temp, 'usage-rules');
    const licenses = await readCollection<Record<string, unknown>>(temp, 'licenses');

    if (versions.length !== 1) {
      failures.push(`expected 1 version, got ${versions.length}`);
    } else {
      const version = versions[0];
      if (
        testCase.expect.verificationStatus &&
        version.verificationStatus !== testCase.expect.verificationStatus
      ) {
        failures.push(
          `verificationStatus: expected ${testCase.expect.verificationStatus}, got ${version.verificationStatus}`,
        );
      }
      if (testCase.expect.ruleVersion) {
        const mismatch = rules.filter((rule) => rule.ruleVersion !== testCase.expect.ruleVersion);
        if (mismatch.length > 0) {
          failures.push(`${mismatch.length} rule(s) not ${testCase.expect.ruleVersion}`);
        }
      }
      if (testCase.expect.conflictType) {
        const type = (version.conflict as { type?: string } | undefined)?.type;
        if (type !== testCase.expect.conflictType) {
          failures.push(
            `conflict.type: expected ${testCase.expect.conflictType}, got ${String(type)}`,
          );
        }
      }
      for (const fragment of testCase.expect.ruleConditionsInclude ?? []) {
        const missing = rules.filter(
          (rule) => !(rule.conditions as string[] | undefined)?.some((line) => line.includes(fragment)),
        );
        if (missing.length > 0) {
          failures.push(`${missing.length} rule(s) missing condition fragment "${fragment}"`);
        }
      }
      for (const [dimension, expected] of Object.entries(testCase.expect.ruleStatus ?? {})) {
        const rule = rules.find((item) => item.dimension === dimension);
        if (!rule) {
          failures.push(`missing rule for ${dimension}`);
        } else if (rule.status !== expected) {
          failures.push(`${dimension}: expected ${expected}, got ${rule.status}`);
        }
      }
      if (testCase.expect.ruleStatusAll) {
        const expected = testCase.expect.ruleStatusAll;
        const mismatch = rules.filter((rule) => rule.status !== expected);
        if (rules.length === 0) {
          failures.push('missing usage rules');
        } else if (mismatch.length > 0) {
          failures.push(
            `${mismatch.length} rule(s) not ${expected}: ${mismatch
              .map((rule) => `${String(rule.dimension)}=${String(rule.status)}`)
              .join(', ')}`,
          );
        }
      }
      if (testCase.expect.license) {
        const license = licenses[0];
        for (const [key, expected] of Object.entries(testCase.expect.license)) {
          if (license[key] !== expected) {
            failures.push(`license.${key}: expected ${String(expected)}, got ${String(license[key])}`);
          }
        }
      }
    }

    if (testCase.expect.validateRejected) {
      await metrics();
      const validation = await validate();
      if (validation.ok) {
        failures.push('validate: expected rejection, got ok');
      } else if (
        testCase.expect.validateErrorIncludes &&
        !validation.errors.some((error) => error.includes(testCase.expect.validateErrorIncludes!))
      ) {
        failures.push(
          `validate: expected error including "${testCase.expect.validateErrorIncludes}", got: ${validation.errors.join('; ')}`,
        );
      }
    }
  } finally {
    setDataDir(original);
  }
  return { caseId: testCase.id, ok: failures.length === 0, failures };
}

async function readCollection<T>(dir: string, name: string): Promise<T[]> {
  let files: string[];
  try {
    files = (await readdir(join(dir, name))).filter((file) => file.endsWith('.json'));
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const file of files) {
    out.push(JSON.parse(await readFile(join(dir, name, file), 'utf8')) as T);
  }
  return out;
}

export interface EvaluationResult {
  total: number;
  passed: string[];
  failures: CaseResult[];
}

export async function evaluateCases(): Promise<EvaluationResult> {
  const cases = await loadCases();
  const passed: string[] = [];
  const failures: CaseResult[] = [];
  for (const testCase of cases) {
    const temp = await mkdtemp(join(tmpdir(), 'fontledger-case-'));
    try {
      const result = await runCase(testCase, temp);
      if (result.ok) passed.push(result.caseId);
      else failures.push(result);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  return { total: cases.length, passed, failures };
}
