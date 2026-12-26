import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { completeReport } from './helpers/fleet-config-fs-fixture.js';

let cache, directory, node, refresh, resolve, signal, report, started;
const capacity = () => cache.getRemoteCapacity(node.canonical_id);
const publish = rows => directory.refresh({ pool: { query: async () => ({ rows }) } });
const response = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const offline = () => expect(capacity()).toMatchObject({ online: false, effectiveSlots: 0, physicalCapacity: 0 });

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  ({ directory } = await import('../execution-directory/directory.js'));
  const { legacyRecords } = await import('../execution-directory/legacy-policy.js');
  [node] = legacyRecords({ env: { FLEET_WORKER_US_MAC_M4_URL: 'http://127.0.0.1:12345' } });
  await publish([node]);
  cache = await import('../fleet-resource-cache.js');
  const interval = globalThis.setInterval;
  vi.spyOn(globalThis, 'setInterval').mockImplementation((fn, ms) => {
    if (ms === 30000) refresh = fn;
    return interval(fn, ms);
  });
  vi.stubGlobal('fetch', vi.fn((_url, options) => new Promise(done => {
    signal = options.signal;
    resolve = done;
  })));
  started = Date.now();
  report = completeReport(node.profile, {
    resources: { cpu_cores: 12, memory_bytes: 32 * 1024 ** 3, cpu_pressure_percent: 10, memory_pressure_percent: 20 },
  }, started + 5100);
});

afterEach(() => {
  cache.stopFleetRefresh();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function late() {
  cache.startFleetRefresh();
  await vi.advanceTimersByTimeAsync(5000);
  offline();
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(500);
}

async function reply() {
  resolve(response(report));
  await vi.advanceTimersByTimeAsync(0);
}

it('同一份完整样本在窗口内可恢复，周期未追加请求', async () => {
  await late();
  await reply();
  expect(capacity().effectiveSlots).toBeGreaterThan(0);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  ['错机', () => { report.machine_id = 'xian-mac-m1'; }],
  ['伪造执行者', () => { report.worker_id = 'xian-mac-m1'; }],
  ['只有资源', () => { report = { ...report, worker: undefined, runner: undefined, base_admitted: true }; }],
  ['容器探测失败', () => { report.container.probe_succeeded = false; }],
  ['排空', () => { report.drain.active = true; }],
  ['磁盘不达标', () => { report.resources.disk_free_bytes = 1; }],
  ['无效时间', () => { report.observed_at = '2026-02-30T01:02:03.000Z'; }],
  ['旧样本', () => { report.observed_at = new Date(started - 1).toISOString(); }],
  ['未来时间', () => { report.observed_at = new Date(Date.now() + 1).toISOString(); }],
  ['过期容器时间', () => { report.docker.observed_at = new Date(started - 1).toISOString(); }],
  ['伪造时区格式', () => { report.docker.observed_at = report.docker.observed_at.replace('Z', ''); }],
  ['移除', () => publish([])],
  ['原样重发目录', () => publish([node])],
  ['换端点', () => publish([{ ...node, endpoints: { worker: 'http://127.0.0.1:12346' } }])],
  ['换登记身份', () => publish([{ ...node, machine_registry_id: crypto.randomUUID() }])],
  ['停机', () => publish([{ ...node, machine_status: 'inactive' }])],
  ['停用', () => publish([{ ...node, state: 'disabled' }])],
  ['停止轮询', () => cache.stopFleetRefresh()],
])('拒绝迟到回执且不更新成功时间 %s', async (_reason, change) => {
  await late();
  await change();
  await reply();
  offline();
  expect(capacity().last_ping_at).toBeNull();
});

it('硬截止后中断，迟到回调不再写回', async () => {
  await late();
  await vi.advanceTimersByTimeAsync(2500);
  expect(signal.aborted).toBe(true);
  await reply();
  offline();
});

it('定时器尚未调度也不能越过硬截止', async () => {
  cache.startFleetRefresh();
  vi.setSystemTime(started + 8100);
  await reply();
  offline();
});

it('即使采样运行在旧目录上下文中也识别实际停用', async () => {
  directory.withSnapshot(directory.current(), () => cache.startFleetRefresh());
  await vi.advanceTimersByTimeAsync(5500);
  await publish([]);
  await reply();
  offline();
});

it('本轮返回前目录已过期', async () => {
  vi.setSystemTime(started + 26000);
  report = completeReport(node.profile, {}, Date.now() + 5100);
  await late();
  await reply();
  offline();
});

it('更新一轮高压后，旧回调不能减轻压力', async () => {
  await late();
  fetch.mockResolvedValueOnce(response({ ...report, observed_at: new Date().toISOString(),
    resources: { ...report.resources, cpu_pressure_percent: 98 } }));
  await refresh();
  await reply();
  expect(capacity()).toMatchObject({ online: true, pressure: 0.98, effectiveSlots: 0 });
});
