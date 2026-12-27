import {projectGpuObservation} from './fleet-gpu-observation.js';
import studio from '../scripts/fleet-worker/studio-disk.cjs';
import resourcePolicy from '../scripts/fleet-worker/attempt-resource-policy.cjs';
/**
 * Fleet Resource Cache — 全局多机器资源感知
 *
 * 脚本和预检使用逐机资源。
 * 编程额度在读取时按当前授权计算。
 *
 * v2: 心跳可信度增强
 *   - HEARTBEAT_OFFLINE_GRACE_MIN env 控制 offline 判定阈值（默认 10 分钟）
 *   - last_ping_at: 最后一次成功采集的时间戳
 *   - offline_reason: 'no_ping_grace_exceeded' | 'fetch_failed' | null
 */

import { admitLateHealth, readPeriodicHealth } from './fleet-late-health.js';
import { current } from './execution-directory/directory.js';
import { canProvideCodingSlots, workerBridgeUrlFor } from './machine-registry.js';
import { calculatePhysicalCapacity } from './platform-utils.js';
import { parseWorkerResources, cachedResourceReason } from './fleet-resource-health.js';

const REFRESH_INTERVAL_MS = 30_000; // 30 秒

/**
 * offline 判定宽限期（分钟）
 * 超过此时间无成功 ping → offline_reason='no_ping_grace_exceeded'
 */
function getOfflineGraceMs() {
  const envVal = parseInt(process.env.HEARTBEAT_OFFLINE_GRACE_MIN, 10);
  const minutes = (!Number.isNaN(envVal) && envVal > 0) ? envVal : 10;
  return minutes * 60 * 1000;
}

// 内存缓存: serverId → {
//   online, stats, physicalCapacity, effectiveSlots, pressure,
//   lastUpdated,   — 每次 refresh 尝试（无论成功失败）的时间戳
//   last_ping_at,  — 最后一次成功采集的时间戳（null 表示从未成功）
//   offline_reason — null | 'fetch_failed' | 'no_ping_grace_exceeded'
// }
const _cache = new Map();
const scriptChecks = new WeakMap();
export const SCRIPT_PRESSURE_LIMIT = 0.9;

let _refreshTimer = null;
let _refreshGeneration = 0;

const activeProbes = new Set();
const WORKER_HEALTH_TIMEOUT_MS = 5_000;
const WORKER_HEALTH_CUTOFF_MS = 8_000;

/** 经 fleet-worker /health 采集一台 worker 的资源（映射为旧 stats 形状，公式零变化） */
async function collectWorkerHttpStats(server, { signal, probe }) {
  const baseUrl = workerBridgeUrlFor(server.id, process.env);
  if (!baseUrl) throw new Error(`worker_url_unresolvable:${server.id}`);
  const response = await fetch(`${baseUrl}/health`, {
    signal,
    ...(probe ? { redirect: 'error' } : { headers: { 'x-cecelia-script-pressure': '1' } }),
  });
  if (!response?.ok) throw new Error(`worker_health_http_${response?.status}`);
  const health = probe ? await readPeriodicHealth(response) : await response.json();
  if (probe) Object.assign(probe, { baseUrl, response, health });
  const stats = parseWorkerResources(health, server.id);
  if (probe || !Object.hasOwn(health, 'script_pressure')) return stats;
  const pressure = health.script_pressure;
  const checked = parseWorkerResources({
    ...health, observed_at: pressure?.observed_at,
    resources: {
      ...health.resources,
      cpu_pressure_percent: pressure?.cpu_pressure_percent,
      memory_pressure_percent: pressure?.memory_pressure_percent,
    },
  }, server.id);
  if (checked.observedAt <= stats.observedAt) throw new Error('worker_health_stale');
  return checked;
}

async function collectServerStats(server, prevLastPingAt, request) {
  try {
    // 2026-09-13 采集改 fleet-worker HTTP /health（handoff 202609131958 next_steps#1）：
    // 旧路径两条全是病——isLocal 采到【Brain 所在机】（Brain 迁 us-vps 后把 VPS 被
    // openclaw 邻居顶高的压力记在 us-mac-m4 头上 → effectiveSlots=0 → tick 永不派发）；
    // ssh 采集在 Brain 容器内无通路恒 offline。worker :5231 /health 自带 resources 段
    //（三台实测可达），且「health 可达」恰好就是「能接活」的正确语义。
    const stats = await collectWorkerHttpStats(server, request);

    const totalMemMB = Math.round(stats.memory.totalGB * 1024);
    const cpuCores = stats.cpu.cores;
    const physicalCapacity = calculatePhysicalCapacity(totalMemMB, cpuCores, resourcePolicy.BASE_SLOT.memoryBytes / 1024 ** 2, resourcePolicy.BASE_SLOT.cpus);

    const cpuPressure = stats.cpu.usagePercent / 100;
    const memPressure = stats.memory.usagePercent / 100;
    const maxPressure = Math.max(cpuPressure, memPressure);
    const effectiveSlots = Math.max(0, Math.floor(physicalCapacity * (1 - maxPressure)));

    return {
      online: true,
      stats,
      physicalCapacity,
      effectiveSlots,
      pressure: maxPressure,
      lastUpdated: Date.now(),
      last_ping_at: Date.now(),    // 成功采集 → 更新 ping 时间
      offline_reason: null,
      admission_reason: null,
    };
  } catch (error) {
    return offlineEntry(prevLastPingAt, error);
  }
}

function offlineEntry(prevLastPingAt, error) {
  const now = Date.now();
  const graceMs = getOfflineGraceMs();
  // 从未成功 → fetch_failed；曾经成功但超出宽限 → no_ping_grace_exceeded
  const offline_reason = (prevLastPingAt === null || prevLastPingAt === undefined)
    ? 'fetch_failed'
    : (now - prevLastPingAt > graceMs ? 'no_ping_grace_exceeded' : 'fetch_failed');

  return {
    online: false,
    stats: null,
    physicalCapacity: 0,
    effectiveSlots: 0,
    pressure: 1,
    lastUpdated: now,
    last_ping_at: prevLastPingAt ?? null,   // 保留上次成功时间戳（如有）
    offline_reason,
    admission_reason: /^worker_health_[a-z_]+$/.test(error?.message)
      ? error.message : 'worker_health_unavailable',
  };
}

async function refreshServer(server, snapshot, generation) {
  const previous = _cache.get(server.id);
  const lastPing = previous?.last_ping_at ?? null;
  const controller = new AbortController();
  const probe = { snapshot, node: server.node, startedAt: Date.now() };
  const start = performance.now();
  const elapsed = () => Math.max(Date.now() - probe.startedAt, performance.now() - start);
  const pending = collectServerStats(server, lastPing, { signal: controller.signal, probe });
  if (previous) scriptChecks.set(previous, pending);

  function publish(entry) {
    const next = { ...entry, id: server.id, role: server.role };
    if (server.id === studio.STUDIO) {
      next.studioDisk = entry.online ? studio.projectStudioDisk(probe.health?.studio_disk) : previous?.studioDisk;
    }
    const high = previous?.scriptHigh ?? previous;
    if (high?.pressure >= SCRIPT_PRESSURE_LIMIT && !cachedResourceReason(high)
        && (!entry.online || entry.stats.observedAt <= high.stats.observedAt)) {
      next.scriptHigh = high;
      if (entry.pressure < SCRIPT_PRESSURE_LIMIT) scriptChecks.set(next, pending);
    }
    _cache.set(server.id, next);
    return next;
  }

  // 五秒撤销容量，保留原连接。超时写入本身也是后续恢复所需的唯一缓存凭据。
  let offline;
  function expire() {
    if (generation === _refreshGeneration && !offline && _cache.get(server.id) === previous) {
      offline = publish(offlineEntry(lastPing));
    }
  }
  const soft = setTimeout(expire, WORKER_HEALTH_TIMEOUT_MS);
  const hard = setTimeout(() => controller.abort(), WORKER_HEALTH_CUTOFF_MS);
  function cancel() {
    if (previous && scriptChecks.get(previous) === pending) scriptChecks.delete(previous);
    clearTimeout(soft);
    clearTimeout(hard);
    controller.abort();
  }
  activeProbes.add(cancel);
  try {
    const entry = await pending;
    if (generation !== _refreshGeneration) return;
    if (!offline && elapsed() < WORKER_HEALTH_TIMEOUT_MS) {
      if (_cache.get(server.id) === previous) publish(entry);
      return;
    }
    expire();
    if (entry.online && offline && _cache.get(server.id) === offline
        && !controller.signal.aborted && elapsed() < WORKER_HEALTH_CUTOFF_MS
        && admitLateHealth(probe, previous) && elapsed() < WORKER_HEALTH_CUTOFF_MS) {
      publish(entry);
    }
  } finally {
    clearTimeout(soft);
    clearTimeout(hard);
    activeProbes.delete(cancel);
  }
}

/**
 * 刷新所有编程机器的缓存
 */
async function refreshFleetCache() {
  let computeServers, snapshot;
  try {
    snapshot = current();
    // 未发布/过期/不可读不代表成功空目录，保留之前的样本直到其自然过期。
    if (!snapshot || !Array.isArray(snapshot.nodes)) return;
    computeServers = snapshot.nodes.map(node => {
      if (!node || typeof node.canonical_id !== 'string' || !node.canonical_id) {
        throw new Error('fleet_directory_nodes_invalid');
      }
      return { id: node.canonical_id, node };
    });
  } catch {
    console.warn('[fleet-cache] 目录不可用，保留现有缓存');
    return;
  }

  const generation = ++_refreshGeneration;
  const currentIds = new Set(computeServers.map(server => server.id));
  // 成功读取的成员关系立即生效，不能等其它worker采样结束才撤掉旧容量。
  for (const id of _cache.keys()) if (!currentIds.has(id)) _cache.delete(id);
  await Promise.allSettled(computeServers.map(server => refreshServer(server, snapshot, generation)));
  // 较旧的并发采样不能复活已删除节点，或覆盖较新离线/健康结果。
  if (generation !== _refreshGeneration) return;

  const online = [..._cache.values()].filter(e => e.online).length;
  const total = computeServers.length;
  console.log(`[fleet-cache] 刷新完成: ${online}/${total} 在线, 总 effectiveSlots=${getTotalEffectiveSlots()}`);
}

// 同一份高压缓存只复核一次。周期采样优先，脚本复核不改变全局容量。
export async function recheckScriptPressure(target, deadline) {
  const previous = _cache.get(target.id);
  const high = previous?.scriptHigh ?? previous;
  if (!previous?.online || Date.now() - high.stats.observedAt < REFRESH_INTERVAL_MS / 2) return target;
  const remaining = deadline - Date.now();
  const pending = scriptChecks.get(previous);
  if (remaining <= 0 && !pending) return target;

  const controller = new AbortController();
  let timer;
  const timeout = new Promise(resolve => {
    const expire = () => {
      resolve({ admission_reason: 'worker_health_timeout', lastUpdated: Date.now() });
      controller.abort();
    };
    if (remaining <= 0) expire();
    else timer = setTimeout(expire, remaining);
  });
  const check = Promise.race([
    pending ?? collectServerStats(previous, previous.last_ping_at, { signal: controller.signal }),
    timeout,
  ]);
  if (!pending) scriptChecks.set(previous, check);
  const sample = await check;
  clearTimeout(timer);
  const currentEntry = _cache.get(target.id);
  if (currentEntry !== previous || scriptChecks.get(previous) !== (pending ?? check)) {
    return getScriptHostStatus(target.id);
  }
  const admission_reason = cachedResourceReason(sample);
  if (admission_reason) {
    return { online: false, admission_reason, lastUpdated: sample.lastUpdated };
  }
  if (sample.stats.observedAt <= high.stats.observedAt) {
    return { ...target, lastUpdated: sample.lastUpdated };
  }
  if (sample.pressure >= SCRIPT_PRESSURE_LIMIT) previous.scriptHigh = sample;
  return {
    online: true, pressure: sample.pressure, cpu: sample.stats.cpu, memory: sample.stats.memory,
    observed_at: new Date(sample.stats.observedAt).toISOString(), lastUpdated: sample.lastUpdated,
  };
}

/**
 * 启动定时刷新（在 tick loop 启动时调用）
 */
export function startFleetRefresh() {
  if (_refreshTimer) return;
  console.log(`[fleet-cache] 启动定时刷新 (${REFRESH_INTERVAL_MS / 1000}s, grace=${getOfflineGraceMs() / 60000}min)`);
  const timer = setInterval(() => {
    if (_refreshTimer === timer) return refreshFleetCache();
  }, REFRESH_INTERVAL_MS);
  _refreshTimer = timer;
  refreshFleetCache();
}

/**
 * 停止定时刷新
 */
export function stopFleetRefresh() {
  if (_refreshTimer) {
    clearInterval(_refreshTimer);
    _refreshTimer = null;
    ++_refreshGeneration;
    for (const cancel of activeProbes) cancel();
    activeProbes.clear();
  }
}

/**
 * 获取所有编程机器的资源状态
 * @returns {Array<{id, role, online, physicalCapacity, effectiveSlots, pressure, stats, lastUpdated, last_ping_at, offline_reason}>}
 */
export function getFleetStatus() {
  return [..._cache.values()].map(entry => hostStatus(entry));
}

export function getScriptHostStatus(id) {
  const cached = _cache.get(id);
  if (!cached) return;
  return hostStatus(cached, cached.online && cached.scriptHigh ? cached.scriptHigh : cached);
}

function hostStatus(cached, entry = cached) {
  const admission_reason = cachedResourceReason(entry);
  const stale = admission_reason === 'worker_health_stale';
  // 数据过期时整体降级为 offline，但保留原始 offline_reason（或标 no_ping_grace_exceeded）
  const online = entry.online && !admission_reason;
  const offline_reason = online
    ? null
    : (entry.offline_reason || (stale ? 'no_ping_grace_exceeded' : null));

  return {
    ...(cached.id === studio.STUDIO ? { studioDisk: studio.projectStudioDisk(cached.studioDisk) } : {}),
    id: cached.id,
    role: cached.role,
    online,
    physicalCapacity: entry.physicalCapacity,
    effectiveSlots: online ? entry.effectiveSlots : 0,
    pressure: online ? entry.pressure : 1,
    gpu: projectGpuObservation({...entry.stats?.gpu,schema_version:'fleet-gpu-observation/v1',scope:'host'}),
    cpu: entry.stats?.cpu || null,
    memory: entry.stats?.memory || null,
    disk: entry.stats?.disk || null,
    observed_at: Number.isFinite(entry.stats?.observedAt)
      ? new Date(entry.stats.observedAt).toISOString() : null,
    lastUpdated: entry.lastUpdated,
    last_ping_at: entry.last_ping_at ?? null,
    offline_reason,
    admission_reason,
  };
}

/**
 * 获取指定机器的可用 slot 数
 * @param {string} serverId
 * @returns {{online, effectiveSlots, physicalCapacity, pressure, last_ping_at, offline_reason} | null}
 */
export function getRemoteCapacity(serverId) {
  const entry = _cache.get(serverId);
  if (!entry) return null;
  const admission_reason = cachedResourceReason(entry);
  const online = entry.online && !admission_reason;
  return {
    online,
    effectiveSlots: online && canProvideCodingSlots(serverId) ? entry.effectiveSlots : 0,
    physicalCapacity: entry.physicalCapacity,
    pressure: online ? entry.pressure : 1,
    last_ping_at: entry.last_ping_at ?? null,
    offline_reason: online ? null : (entry.offline_reason || null),
    admission_reason,
  };
}

/**
 * 检查指定机器是否在线且数据新鲜
 * @param {string} serverId
 * @returns {boolean}
 */
export function isServerOnline(serverId) {
  const entry = _cache.get(serverId);
  if (!entry) return false;
  return entry.online && !cachedResourceReason(entry);
}

/**
 * 获取所有在线编程机器的总 effectiveSlots
 * @returns {number}
 */
export function getTotalEffectiveSlots() {
  let total = 0;
  for (const id of _cache.keys()) total += getRemoteCapacity(id).effectiveSlots;
  return total;
}
