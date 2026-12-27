import { current, endpointValid, withSnapshot } from './execution-directory/directory.js';
import { LEGACY_BINDINGS } from './execution-directory/legacy-policy.js';
import { evaluateBaseAdmission } from './orchestrator/fleet-node/node-admission.js';

// 与 Worker projectHealth 的 macOS 周期响应一致，不接收自报身份、准入结论或脚本复核分项。
const REPORT_KEYS = new Set([
  'schema_version', 'machine_id', 'observed_at', 'worker', 'runner', 'os', 'orbstack', 'docker',
  'resources', 'git', 'node', 'codex', 'tailscale', 'callback', 'time_sync', 'power', 'launchd',
  'worktree', 'container', 'runtime_resources', 'drain', 'gpu', 'studio_disk',
]);

export async function readPeriodicHealth(response) {
  if (!response.body) return response.json();
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 65_536) throw new Error('worker_health_too_large');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

function observedDuring(value, start, end) {
  const time = Date.parse(value);
  return time >= start && time <= end && new Date(time).toISOString() === value;
}

// /health 只报告机器 ID，不能用它证明需要额外身份凭据的节点。
export function admitLateHealth({ snapshot, node, baseUrl, response, health, startedAt }, previous) {
  const nowMs = Date.now();
  const id = node.canonical_id;
  // 外层调用可固定旧目录。必须同时核对本次请求的视图和实时发布的快照。
  if (current() !== snapshot || withSnapshot(undefined, current) !== snapshot
      || node.state !== 'active' || node.machine_status !== 'active'
      || node.platform !== 'darwin' || node.identity_mode !== 'legacy-v1'
      || node.worker_id !== id || node.profile?.machine_id !== id
      || !LEGACY_BINDINGS.some(([machine, registry]) => machine === id && registry === node.machine_registry_id)
      || !endpointValid(baseUrl) || node.endpoints.worker !== baseUrl) return false;

  if (response.status !== 200 || response.redirected
      || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type'))
      || (response.url && response.url !== new URL(`${baseUrl}/health`).href)
      || Object.keys(health).some(key => !REPORT_KEYS.has(key))
      || Object.keys(health.worker ?? {}).some(key => !['protocol_version', 'contract_version', 'version'].includes(key))
      || !['cpu_cores', 'memory_bytes', 'disk_free_bytes'].every(key => Number.isSafeInteger(health.resources[key]))) {
    return false;
  }

  const observed = Date.parse(health.observed_at);
  if (!observedDuring(health.observed_at, startedAt, nowMs)
      || !observedDuring(health.docker?.observed_at, observed, nowMs)
      || observed <= previous?.stats?.observedAt || observed <= previous?.scriptHigh?.stats?.observedAt) {
    return false;
  }
  return evaluateBaseAdmission(health, { profile: node.profile, nowMs }).base_admitted;
}
