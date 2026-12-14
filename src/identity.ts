import type { Candidate } from './types.js';
import { stableId } from './util.js';

export function candidateFamilyId(candidate: Candidate): string {
  return stableId('fam', [candidate.name.toLowerCase()]);
}

export function candidateVersionKey(candidate: Candidate): string {
  return candidate.version ?? `commit:${candidate.repositoryCommit ?? candidate.licenseUrl}`;
}

export function candidateVersionId(candidate: Candidate): string {
  return stableId('ver', [candidateFamilyId(candidate), candidateVersionKey(candidate)]);
}
