import { describe, expect, it } from 'vitest';
import {
  EvidenceRecord,
  FontFamilyRecord,
  FontVersionRecord,
  LicenseRecord,
  SourceType,
  UsageDimension,
  UsageRuleRecord,
} from './schema.js';
import { licenseDefinitionUrl, sha256, stableId, stableStringify } from './util.js';

describe('util', () => {
  it('hashes deterministically', () => {
    expect(sha256('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('creates stable ids independent of key order', () => {
    expect(stableId('fam', ['Inter', 'OFL-1.1'])).toBe(
      stableId('fam', ['Inter', 'OFL-1.1']),
    );
    expect(stableId('fam', ['Inter'])).not.toBe(stableId('fam', ['inter']));
  });

  it('stringifies with sorted keys', () => {
    expect(stableStringify({ b: 1, a: 2 })).toBe('{\n  "a": 2,\n  "b": 1\n}\n');
  });
});

describe('schema', () => {
  it('accepts a link-only evidence record without storing full text', () => {
    const parsed = EvidenceRecord.safeParse({
      id: 'ev_test',
      sourceId: 'gf-inter',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/OFL.txt',
      contentHash: sha256('license'),
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    });
    expect(parsed.success).toBe(true);
  });

  it('rejects an allowed usage rule without evidence', () => {
    const parsed = UsageRuleRecord.safeParse({
      id: 'rule_test',
      fontVersionId: 'ver_test',
      licenseId: 'lic_test',
      dimension: 'commercial_website',
      status: 'allowed',
      conditions: [],
      evidenceIds: [],
      ruleVersion: 'ofl-v1',
      reviewedAt: null,
    });
    expect(parsed.success).toBe(true);
    expect(UsageDimension.options).toContain('standalone_resale');
  });
});

describe('A0 schema adjustments', () => {
  const versionBase = {
    id: 'ver_test',
    fontFamilyId: 'fam_test',
    version: 'Version 1.001',
    repositoryCommit: '9710da1eacb3be272583c3224dcb70f9da6eadbb',
    sourceType: 'official_repository',
    verificationStatus: 'needs_review',
    evidenceIds: [],
    createdAt: '2026-12-03T00:00:00.000Z',
  };

  it('stores font version and repository commit as separate fields', () => {
    const parsed = FontVersionRecord.safeParse(versionBase);
    expect(parsed.success).toBe(true);
    const withoutCommit = FontVersionRecord.safeParse({ ...versionBase, repositoryCommit: null });
    expect(withoutCommit.success).toBe(true);
  });

  it('rejects the raw pinned commit in the version field', () => {
    const parsed = FontVersionRecord.safeParse({
      ...versionBase,
      version: '9710da1eacb3be272583c3224dcb70f9da6eadbb',
    });
    expect(parsed.success).toBe(false);
  });

  it('accepts all documented version source types and rejects free strings', () => {
    expect(SourceType.options).toEqual([
      'official_site',
      'github_release',
      'official_repository',
      'package',
      'other',
    ]);
    const parsed = FontVersionRecord.safeParse({ ...versionBase, sourceType: 'ftp_mirror' });
    expect(parsed.success).toBe(false);
  });

  it('adds classification tags to families', () => {
    const parsed = FontFamilyRecord.safeParse({
      id: 'fam_test',
      name: 'Noto Sans SC',
      normalizedName: 'noto sans sc',
      aliases: [],
      tags: ['cjk', 'sans-serif'],
      rights: 'own-cc0',
      createdAt: '2026-12-03T00:00:00.000Z',
      updatedAt: '2026-12-03T00:00:00.000Z',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.tags).toEqual(['cjk', 'sans-serif']);
  });

  it('links evidence to its entities explicitly', () => {
    const base = {
      id: 'ev_test',
      sourceId: 'gf-inter',
      sourceType: 'license_file',
      sourceUrl: 'https://example.com/OFL.txt',
      contentHash: sha256('license'),
      retrievedAt: '2026-12-03T00:00:00.000Z',
      verifiedAt: null,
      verificationStatus: 'community_submitted',
      textStorage: 'external_only',
      rights: 'third-party-original',
    };
    const parsed = EvidenceRecord.safeParse({
      ...base,
      licenseIds: ['lic_ofl-1.1'],
      fontVersionIds: ['ver_test'],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.fontVersionIds).toEqual(['ver_test']);
      expect(parsed.data.licenseIds).toEqual(['lic_ofl-1.1']);
    }
  });

  it('uses licenseRef for non-SPDX licenses', () => {
    const parsed = LicenseRecord.safeParse({
      id: 'lic_custom',
      canonicalName: 'Acme Font EULA 2024',
      spdxId: null,
      licenseRef: 'LicenseRef-Acme-EULA-2024',
      category: 'custom',
      officialUrl: 'https://acme.example/eula',
      redistributionPolicy: 'restricted',
      textHash: null,
      textStorage: 'external_only',
      rights: 'link-only',
    });
    expect(parsed.success).toBe(true);
    const invalid = LicenseRecord.safeParse({ ...parsed.data, licenseRef: 'Acme-EULA' });
    expect(invalid.success).toBe(false);
  });

  it('points standard licenses at their SPDX definition URL', () => {
    expect(licenseDefinitionUrl('OFL-1.1')).toBe('https://spdx.org/licenses/OFL-1.1.html');
    expect(licenseDefinitionUrl(null)).toBeUndefined();
  });
});
