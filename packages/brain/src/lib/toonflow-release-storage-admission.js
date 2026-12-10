import { isDeepStrictEqual } from 'node:util';
import { CANVAS_SOURCE, canvasSourceFailure } from './canvas-batch-source-policy.js';
import { RELEASE_STORAGE_SCOPE, readCanvasStoragePolicy } from './canvas-storage-policy.js';
import { readCanvasStorageSource, verifyCanvasStorageCandidateAssertions } from './canvas-storage-source.js';

export function isReleaseStoragePull(candidate) {
  return candidate?.repo === CANVAS_SOURCE.source_repo && candidate.pr === 175;
}

export function matchesReleaseStorageCandidate(candidate, branch) {
  if (!isReleaseStoragePull(candidate)) return false;
  const policy = readCanvasStoragePolicy(undefined, RELEASE_STORAGE_SCOPE);
  return candidate.pr === policy.pull_request && candidate.head === policy.candidate.revision
    && candidate.base === policy.product.revision
    && candidate.url === `https://github.com/${candidate.repo}/pull/${policy.pull_request}`
    && branch === 'cp-12100640-toonflow-release-storage';
}

export async function verifyReleaseStorageAdmission(db, candidate, paths) {
  const policy = readCanvasStoragePolicy(undefined, RELEASE_STORAGE_SCOPE);
  if (!isDeepStrictEqual(paths, policy.profile.candidatePaths)) throw canvasSourceFailure('TOONFLOW_CODING_PROTECTED_PATH');
  // The active source joins the authorizing decision, its projection and independent witness.
  await readCanvasStorageSource(db, RELEASE_STORAGE_SCOPE, policy);
  await verifyCanvasStorageCandidateAssertions(db, candidate.head, undefined, policy);
}
