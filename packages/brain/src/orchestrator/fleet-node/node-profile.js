import resourcePolicy from '../../../scripts/fleet-worker/attempt-resource-policy.cjs';
import { readFileSync } from 'node:fs';

const REGISTRY_URL = new URL('../../../config/fleet-node-profiles.json', import.meta.url);
const STUDIO_DISK = Object.freeze({ disk_min_free_gib: 180, disk_max_used_percent: 90 });
const STANDARD_RESOURCES = Object.freeze({
  cpu_cores: 6,
  memory_gib: 8,
  disk_min_free_gib: 10,
  disk_max_used_percent: 85,
  cpu_pressure_max_percent: 90,
  memory_pressure_max_percent: 90,
});
const CANONICAL_BASELINE = Object.freeze({
  capacities: Object.freeze({
    'us-mac-m4': 7,
    'xian-mac-m4': 8,
    'xian-mac-m1': 8,
  }),
  worker_bind_hosts: Object.freeze({
    'us-mac-m4': '127.0.0.1',
    'xian-mac-m4': '100.86.57.69',
    'xian-mac-m1': '100.88.166.55',
  }),
  brain_health_urls: Object.freeze({
    'us-mac-m4': 'http://127.0.0.1:5221/api/brain/health',
    'xian-mac-m4': 'http://100.71.151.105:5221/api/brain/health',
    'xian-mac-m1': 'http://100.71.151.105:5221/api/brain/health',
  }),
  runner_image_digest: 'sha256:aeaf290525a623a2182fdce5376ca914e9de2d0b1bab0ba18d7d07b9ea379033',
  runtime_resources: Object.freeze({
    postgres: Object.freeze({
      image_digest: 'pgvector/pgvector:pg15@sha256:a20a57d7aa5217a6af0a391ccf69f4a8512406d6c14be08132f801468cc3cc62',
    }),
  }),
  resources: Object.freeze({
    'us-mac-m4': Object.freeze({ ...STANDARD_RESOURCES, ...STUDIO_DISK }),
    'xian-mac-m4': STANDARD_RESOURCES,
    'xian-mac-m1': STANDARD_RESOURCES,
  }),
  launchd: Object.freeze({
    domain: 'system',
    kind: 'LaunchDaemon',
  }),
  version_policy: Object.freeze({
    os: '15.6.1',
    orbstack: '2.2.1',
    worker_protocol: 'kernel-harness/v1',
    worker_contract: 'fleet-node-health/v1',
    worker: '1.273.146',
    runner: 'cecelia-runner/v1',
    git: '2.39.5',
    node: '25.8.0',
    codex: '0.147.0',
  }),
});
const CANONICAL_IDS = Object.freeze(Object.keys(CANONICAL_BASELINE.capacities));
const PROFILE_KEYS = [
  'machine_id',
  'capacity',
  'worker_bind_host',
  'brain_health_url',
  'runner_image_digest',
  'runtime_resources',
  'resources',
  'launchd',
  'version_policy',
];

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value, requiredKeys) {
  if (!isRecord(value)) return false;
  const actualKeys = Object.keys(value);
  return actualKeys.length === requiredKeys.length
    && requiredKeys.every((key) => Object.hasOwn(value, key));
}

function matchesCanonicalRecord(value, canonical) {
  const keys = Object.keys(canonical);
  return hasExactKeys(value, keys)
    && keys.every((key) => value[key] === canonical[key]);
}

export function validateNodeProfile(profile) {
  if (!hasExactKeys(profile, PROFILE_KEYS)) return false;
  if (!Object.hasOwn(CANONICAL_BASELINE.capacities, profile.machine_id)) return false;
  if (!Number.isInteger(profile.capacity)
    || profile.capacity !== CANONICAL_BASELINE.capacities[profile.machine_id]) {
    return false;
  }
  if (profile.worker_bind_host !== CANONICAL_BASELINE.worker_bind_hosts[profile.machine_id]) {
    return false;
  }
  if (profile.brain_health_url !== CANONICAL_BASELINE.brain_health_urls[profile.machine_id]) {
    return false;
  }
  if (typeof profile.runner_image_digest !== 'string'
    || !/^sha256:[a-f0-9]{64}$/.test(profile.runner_image_digest)
    || profile.runner_image_digest !== CANONICAL_BASELINE.runner_image_digest) {
    return false;
  }
  if (!hasExactKeys(profile.runtime_resources, ['postgres'])
    || !hasExactKeys(profile.runtime_resources.postgres, ['image_digest'])
    || profile.runtime_resources.postgres.image_digest
      !== CANONICAL_BASELINE.runtime_resources.postgres.image_digest) {
    return false;
  }
  return matchesCanonicalRecord(profile.resources, CANONICAL_BASELINE.resources[profile.machine_id])
    && matchesCanonicalRecord(profile.launchd, CANONICAL_BASELINE.launchd)
    && matchesCanonicalRecord(profile.version_policy, CANONICAL_BASELINE.version_policy);
}

export function validateNodeProfileRegistry(candidateProfiles) {
  const valid = Array.isArray(candidateProfiles)
    && candidateProfiles.length === CANONICAL_IDS.length
    && candidateProfiles.every(validateNodeProfile)
    && candidateProfiles.every((profile, index) => profile.machine_id === CANONICAL_IDS[index])
    && new Set(candidateProfiles.map((profile) => profile.machine_id)).size
      === candidateProfiles.length;
  if (!valid) throw new Error('invalid_fleet_node_registry');
  return true;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

const registry = JSON.parse(readFileSync(REGISTRY_URL, 'utf8'));
validateNodeProfileRegistry(registry.profiles);
const profiles = deepFreeze(registry.profiles);
const profilesById = new Map(profiles.map((profile) => [profile.machine_id, profile]));

export const ROLE_WEIGHTS = resourcePolicy.ROLE_WEIGHTS;

let executionProfileReader=()=>[];
export function bindExecutionProfileReader(reader){executionProfileReader=reader;}

export function listNodeProfiles() {
  return Object.freeze(executionProfileReader().map(n=>n.profile).sort((a,b)=>profiles.findIndex(p=>p.machine_id===a.machine_id)-profiles.findIndex(p=>p.machine_id===b.machine_id)));
}

export function getNodeProfile(machineId) {
  const profile=executionProfileReader().find(n=>n.canonical_id===machineId)?.profile;
  if(!profile)throw new Error('unknown_fleet_node');
  return profile;
}

export function getRoleCapacity({ baseCapacity, role } = {}) {
  if (typeof role !== 'string' || !Object.hasOwn(ROLE_WEIGHTS, role)) {
    throw new Error('unknown_fleet_role');
  }
  if (!Number.isInteger(baseCapacity) || baseCapacity < 0) {
    throw new Error('invalid_fleet_capacity');
  }

  const weight = ROLE_WEIGHTS[role];
  return {
    role,
    weight,
    capacity: Math.floor(baseCapacity / weight),
  };
}

// 安装器只读取受控部署配置；它不构成Brain派发授权。
export function getDeploymentNodeProfile(machineId){
 const profile=profilesById.get(machineId);if(!profile)throw Error('unknown_fleet_node');return profile;
}
export function listDeploymentNodeProfiles(){return profiles;}

// 仅接受当前目录的原对象。旧登记保留原始配置及哈希，磁盘策略只在准入时转换。
function resolveRegisteredAdmissionProfile(profile) {
  if (!isRecord(profile) || !executionProfileReader().some(node =>
    node.profile === profile && node.canonical_id === profile.machine_id
    && node.platform === 'darwin' && node.identity_mode === 'legacy-v1' && node.state === 'active'
  )) return null;
  if (!/^\d+\.\d+\.\d+$/.test(profile.version_policy?.os ?? '')) return null;
  const legacyStudio = profile.machine_id === 'us-mac-m4'
    && matchesCanonicalRecord(profile.resources, STANDARD_RESOURCES);
  const effective = legacyStudio
    ? Object.freeze({ ...profile, resources: Object.freeze({ ...profile.resources, ...STUDIO_DISK }) })
    : profile;
  const valid = validateNodeProfile({
    ...effective,
    version_policy: { ...profile.version_policy, os: CANONICAL_BASELINE.version_policy.os },
  });
  return valid ? effective : null;
}

export function validateRegisteredAdmissionProfile(profile) {
  return resolveRegisteredAdmissionProfile(profile) !== null;
}

export function resolveAdmissionProfile(profile) {
  return validateNodeProfile(profile) ? profile : resolveRegisteredAdmissionProfile(profile);
}
