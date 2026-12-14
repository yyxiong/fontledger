import { describe, expect, it } from 'vitest';
import { candidateFamilyId, candidateVersionId } from './identity.js';
import type { Candidate } from './types.js';

const BASE: Candidate = {
  id: 'cand_test',
  sourceId: 'gf-test',
  name: 'Test Font',
  licenseUrl: 'https://example.com/OFL.txt',
  repositoryCommit: '9710da1eacb3be272583c3224dcb70f9da6eadbb',
  version: null,
  tags: [],
  status: 'confirmed',
  discoveredAt: '2026-12-03T00:00:00.000Z',
};

describe('candidate identity', () => {
  it('derives stable family and version ids', () => {
    expect(candidateFamilyId(BASE)).toBe(candidateFamilyId({ ...BASE }));
    expect(candidateVersionId(BASE)).toBe(candidateVersionId({ ...BASE }));
  });

  it('uses font version before repository commit and falls back to licenseUrl', () => {
    const versioned = { ...BASE, version: '2.138', repositoryCommit: 'a'.repeat(40) };
    const committed = { ...BASE, version: null, repositoryCommit: 'b'.repeat(40) };
    const fallback = { ...BASE, version: null, repositoryCommit: null };
    expect(candidateVersionId(versioned)).not.toBe(candidateVersionId(committed));
    expect(candidateVersionId(committed)).not.toBe(candidateVersionId(fallback));
    expect(candidateVersionId(versioned)).toBe(candidateVersionId({ ...versioned }));
  });
});
