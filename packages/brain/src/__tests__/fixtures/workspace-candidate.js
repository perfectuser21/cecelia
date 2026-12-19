import {randomUUID} from 'node:crypto';
import {evidenceHash} from '../../lib/release-index.js';

export const sha = '1'.repeat(40);
const environment = 'staging:' + sha;
const repo = 'perfectuser21/zenithjoy-workspace';
export const observed_at = '2026-12-19T01:00:00.000Z';
export const attempt = 'github:50464836382:50467926438:1:candidate';

export function seal({release, observation}) {
  const {environment, target, payload} = release;
  release.manifest_sha256 = evidenceHash({environment, target, payload});
  observation.payload_sha256 = evidenceHash(observation.payload);
  return {release, observation};
}

export function fixture(target, attempt_key = attempt) {
  const components = [
    {kind: 'repo', repo, revision: '2'.repeat(40)},
    {kind: 'repo', repo, revision: sha},
    {kind: 'code', repo, revision: sha, path: 'controller.js', digest: 'sha256:' + 'a'.repeat(64)},
  ];
  const verification = {status: 'verified', ci_status: 'verified', definition_status: 'verified',
    step_coverage_status: 'verified', gaps: []};
  const release = {id: randomUUID(), environment, target, payload: {components, verification}};
  const fields = {observed_at, attempt_key, event_key: attempt_key + ':' + target,
    collector: 'phone-adb-deployer', evidence_ref: 'deployment-sha256:' + 'c'.repeat(64)};
  const observation = {id: randomUUID(), release_id: release.id, ...fields,
    payload: {...fields, environment, target, components: structuredClone(components).reverse()}};
  return seal({release, observation});
}
