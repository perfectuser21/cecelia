import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';

const safety = vi.hoisted(() => ({
  query: vi.fn(async () => { throw new Error('launchd_test_canonical_db_forbidden'); }),
}));
vi.mock('../db.js', () => ({ default: { query: safety.query } }));

vi.mock('../notifier.js', () => ({ sendBark: vi.fn().mockResolvedValue(true) }));
vi.mock('../alerting.js', () => ({ raise: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../incident-reporter.js', () => ({ reportIncident: vi.fn().mockResolvedValue(undefined) }));

import {
  runLaunchdPatrol,
  __resetLaunchdPatrolForTest,
  MUST_RUN_DAEMONS,
  MUST_LISTEN_PORTS,
  MUST_LOAD_DAEMONS,
} from '../launchd-patrol.js';
import { sendBark } from '../notifier.js';
import { raise } from '../alerting.js';
import { reportIncident } from '../incident-reporter.js';
import canonicalPool from '../db.js';
import incidentPool from '../db/pool.js';

// 健康宿主的 fake launchctl/nc 输出；overrides 注入各类坏状态
const HEALTHY_DISABLED_OUT = [
  '\tdisabled services = {',
  '\t\t"com.cecelia.frontend" => disabled',
  '\t\t"com.n8n" => disabled',
  '\t\t"com.openssh.sshd" => enabled',
  '\t}',
].join('\n');

function makeExec(overrides = {}) {
  return vi.fn((cmd) => {
    if (cmd.includes('print-disabled')) {
      if (overrides.hostUnreachable) throw new Error('ssh: connect to host timed out');
      return overrides.disabledOut ?? HEALTHY_DISABLED_OUT;
    }
    const m = cmd.match(/launchctl print system\/([\w.-]+)/);
    if (m) {
      const label = m[1];
      if (overrides.notLoaded?.includes(label)) throw new Error('Could not find service');
      if (overrides.notRunning?.includes(label)) return `system/${label} = {\n\tstate = waiting\n}`;
      return `system/${label} = {\n\tstate = running\n}`;
    }
    const p = cmd.match(/nc -z -G 3 localhost (\d+)/);
    if (p) {
      if (overrides.portDown?.includes(Number(p[1]))) throw new Error('connection refused');
      return '';
    }
    throw new Error(`unexpected cmd: ${cmd}`);
  });
}

function makeAsyncExec(overrides) {
  const exec = makeExec(overrides);
  return async (cmd) => exec(cmd);
}

function addTestPort() {
  MUST_LISTEN_PORTS.push({ port: 12345, name: 'test-api' });
  onTestFinished(() => { MUST_LISTEN_PORTS.pop(); });
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetLaunchdPatrolForTest();
});

afterEach(() => {
  expect(incidentPool).toBe(canonicalPool);
  expect(canonicalPool.query).toBe(safety.query);
  expect(safety.query).not.toHaveBeenCalled();
});

describe('launchd-patrol manifest 核对', () => {
  it('现役服务健康、旧 smoke-nightly 未安装时不探测旧服务、不告警', async () => {
    const exec = makeExec({ notLoaded: ['com.cecelia.smoke-nightly'] });
    const r = await runLaunchdPatrol({ exec, inContainer: false });
    expect(r.ok).toBe(true);
    expect(r.anomalies).toEqual([]);
    expect(exec).not.toHaveBeenCalledWith('launchctl print system/com.cecelia.smoke-nightly');
    expect(r.checked).toBe(1);
    expect(sendBark).not.toHaveBeenCalled();
    expect(raise).not.toHaveBeenCalled();
    expect(reportIncident).not.toHaveBeenCalled();
  });

  it('桥接、保活和旧刷新器已停用，3457 已关闭，只巡检现役防火墙', async () => {
    const disabledOut = [
      '"com.cecelia.bridge" => disabled',
      '"com.cecelia.bridge-keepalive" => disabled',
      '"com.cecelia.token-refresh" => disabled',
    ].join('\n');
    const exec = makeExec({ disabledOut, portDown: [3457] });
    const result = await runLaunchdPatrol({ exec, inContainer: false });
    expect(result.anomalies).toEqual([]);
    expect(exec.mock.calls).toEqual([
      ['launchctl print-disabled system'],
      ['launchctl print system/com.cecelia.pf-firewall'],
    ]);
    expect(sendBark).not.toHaveBeenCalled();
    expect(raise).not.toHaveBeenCalled();
    expect(reportIncident).not.toHaveBeenCalled();
  });

  it('防火墙被 disabled → 检出 + Bark(6h dedupe) + raise P1', async () => {
    const disabledOut = HEALTHY_DISABLED_OUT.replace(
      '"com.n8n" => disabled',
      '"com.n8n" => disabled\n\t\t"com.cecelia.pf-firewall" => disabled',
    );
    const r = await runLaunchdPatrol({ exec: makeExec({ disabledOut }), inContainer: false });
    expect(r.anomalies).toContain('disabled:com.cecelia.pf-firewall');
    expect(reportIncident).toHaveBeenCalledTimes(1);
    expect(reportIncident).toHaveBeenCalledWith(
      'launchd-patrol', 'launchd-patrol:com.cecelia.pf-firewall', 'p1',
      { anomaly: 'disabled:com.cecelia.pf-firewall', msg: '宿主 launchd 巡检发现 1 项异常: disabled:com.cecelia.pf-firewall' },
    );
    expect(sendBark).toHaveBeenCalledWith(
      'launchd 巡检异常',
      expect.stringContaining('disabled:com.cecelia.pf-firewall'),
      expect.objectContaining({
        dedupeKey: expect.stringContaining('launchd-patrol:'),
        dedupeTtlSec: 6 * 3600,
      }),
    );
    expect(raise).toHaveBeenCalledWith(
      'P1',
      'launchd_patrol_anomaly',
      expect.stringContaining('disabled:com.cecelia.pf-firewall'),
    );
  });

  it('daemon 未加载（launchctl print 非零退出）→ not_loaded 检出', async () => {
    const r = await runLaunchdPatrol({
      exec: makeAsyncExec({ notLoaded: ['com.cecelia.pf-firewall'] }),
      inContainer: false,
    });
    expect(r.anomalies).toEqual(['not_loaded:com.cecelia.pf-firewall']);
    expect(reportIncident).toHaveBeenCalledTimes(1);
    expect(reportIncident).toHaveBeenCalledWith('launchd-patrol', 'launchd-patrol:com.cecelia.pf-firewall', 'p1', {
      anomaly: 'not_loaded:com.cecelia.pf-firewall', msg: '宿主 launchd 巡检发现 1 项异常: not_loaded:com.cecelia.pf-firewall',
    });
  });

  it('必跑 daemon state 非 running → not_running 检出', async () => {
    MUST_RUN_DAEMONS.push('com.example.worker');
    onTestFinished(() => { MUST_RUN_DAEMONS.pop(); });
    const r = await runLaunchdPatrol({
      exec: makeExec({ notRunning: ['com.example.worker'] }),
      inContainer: false,
    });
    expect(r.anomalies).toEqual(['not_running:com.example.worker']);
    expect(reportIncident).toHaveBeenCalledTimes(1);
    expect(reportIncident).toHaveBeenCalledWith('launchd-patrol', 'launchd-patrol:com.example.worker', 'p1', {
      anomaly: 'not_running:com.example.worker', msg: '宿主 launchd 巡检发现 1 项异常: not_running:com.example.worker',
    });
  });

  it('周期型 daemon state 非 running 不算异常（只有必跑名单查 state）', async () => {
    const r = await runLaunchdPatrol({
      exec: makeExec({ notRunning: ['com.cecelia.pf-firewall'] }),
      inContainer: false,
    });
    expect(r.anomalies).toEqual([]);
    expect(reportIncident).not.toHaveBeenCalled();
  });

  it('旧自主runner停用后不检查、不告警，也不要求恢复', async () => {
    const exec = makeExec({ notLoaded: ['com.cecelia.coding-workflow-runner'] });
    const r = await runLaunchdPatrol({ exec, inContainer: false });
    expect(MUST_LOAD_DAEMONS).not.toContain('com.cecelia.coding-workflow-runner');
    expect(r.anomalies).toEqual([]);
    expect(exec.mock.calls.some(([cmd]) => cmd.includes('print system/com.cecelia.coding-workflow-runner'))).toBe(false);
    expect(reportIncident).not.toHaveBeenCalled();
  });

  it('端口不通 → port_down 检出', async () => {
    addTestPort();
    const r = await runLaunchdPatrol({
      exec: makeAsyncExec({ portDown: [12345] }),
      inContainer: false,
    });
    expect(r.anomalies).toEqual(['port_down:12345(test-api)']);
    expect(reportIncident).toHaveBeenCalledTimes(1);
    expect(reportIncident).toHaveBeenCalledWith('launchd-patrol', 'launchd-patrol:12345(test-api)', 'p1', {
      anomaly: 'port_down:12345(test-api)', msg: '宿主 launchd 巡检发现 1 项异常: port_down:12345(test-api)',
    });
  });

  it('5200/5201 已随刀3迁 HK，必查端口名单不得再包含（防误告警回归）', async () => {
    const ports = MUST_LISTEN_PORTS.map((p) => p.port);
    expect(ports).not.toContain(5200);
    expect(ports).not.toContain(5201);
  });

  it('宿主不可达（连通性探针失败）→ fail-open，不产生服务异常不告警', async () => {
    const r = await runLaunchdPatrol({
      exec: makeAsyncExec({ hostUnreachable: true }),
      inContainer: false,
    });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('host_unreachable');
    expect(sendBark).not.toHaveBeenCalled();
    expect(raise).not.toHaveBeenCalled();
    expect(reportIncident).not.toHaveBeenCalled();
  });
});

describe('launchd-patrol gate 与 ssh 逃逸', () => {
  it('默认宿主命令等待期间事件循环仍能推进', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'patrol-'));
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(bin, { recursive: true, force: true });
    });
    writeFileSync(join(bin, 'launchctl'), '#!/bin/sh\n/bin/sleep 0.05\n', { mode: 0o700 });
    vi.stubEnv('PATH', bin);
    let advanced = false;
    setImmediate(() => { advanced = true; });
    const result = await runLaunchdPatrol({ inContainer: false });
    expect(advanced).toBe(true);
    expect(result.anomalies).toEqual([]);
  });

  it('15min gate：间隔内二次调用 skipped', async () => {
    const exec = makeExec();
    const t0 = 1_800_000_000_000;
    const r1 = await runLaunchdPatrol({ exec, inContainer: false, now: t0 });
    expect(r1.skipped).toBeUndefined();
    const r2 = await runLaunchdPatrol({ exec, inContainer: false, now: t0 + 60_000 });
    expect(r2.skipped).toBe(true);
    const r3 = await runLaunchdPatrol({ exec, inContainer: false, now: t0 + 16 * 60_000 });
    expect(r3.skipped).toBeUndefined();
  });

  it('容器内（inContainer:true）所有命令包 ssh BatchMode 三件套', async () => {
    const exec = makeExec();
    await runLaunchdPatrol({ exec, inContainer: true, keyExistsFn: (p) => p.endsWith('id_ed25519') });
    for (const [cmd] of exec.mock.calls) {
      expect(cmd).toMatch(/^ssh -i .*id_ed25519 -o StrictHostKeyChecking=no -o UserKnownHostsFile=\/dev\/null -o BatchMode=yes -o ConnectTimeout=10 administrator@host\.docker\.internal '/);
    }
  });

  it('ssh 密钥发现式回退：无 id_ed25519 时用 id_rsa（生产实证：宿主只有 id_rsa，2026-07-12 首跑 Permission denied）', async () => {
    const exec = makeExec();
    await runLaunchdPatrol({ exec, inContainer: true, keyExistsFn: (p) => p.endsWith('id_rsa') });
    for (const [cmd] of exec.mock.calls) {
      expect(cmd).toMatch(/^ssh -i \S+\/\.ssh\/id_rsa -o /);
    }
  });

  it('ssh 密钥一个都不存在时回退 id_ed25519（保持可诊断的错误信息）', async () => {
    const exec = makeExec();
    await runLaunchdPatrol({ exec, inContainer: true, keyExistsFn: () => false });
    expect(exec.mock.calls[0][0]).toMatch(/id_ed25519/);
  });
});

// 一个结果里每个异常都必须委托事故记录，冷却内不得重复发送。
describe('launchd-patrol incident 委托隔离', () => {
  it('多异常各记一次，15min gate 内不重记、不重发告警', async () => {
    addTestPort();
    const exec = makeExec({ notLoaded: ['com.cecelia.pf-firewall'], portDown: [12345] });
    const t0 = 1_800_000_000_000;
    const result = await runLaunchdPatrol({ exec, inContainer: false, now: t0 });
    expect(result.anomalies).toEqual(['not_loaded:com.cecelia.pf-firewall', 'port_down:12345(test-api)']);
    const msg = '宿主 launchd 巡检发现 2 项异常: not_loaded:com.cecelia.pf-firewall, port_down:12345(test-api)';
    expect(reportIncident.mock.calls).toEqual([
      ['launchd-patrol', 'launchd-patrol:com.cecelia.pf-firewall', 'p1', { anomaly: 'not_loaded:com.cecelia.pf-firewall', msg }],
      ['launchd-patrol', 'launchd-patrol:12345(test-api)', 'p1', { anomaly: 'port_down:12345(test-api)', msg }],
    ]);
    expect(sendBark).toHaveBeenCalledTimes(1);
    expect(raise).toHaveBeenCalledTimes(1);
    expect(await runLaunchdPatrol({ exec, inContainer: false, now: t0 + 60_000 })).toEqual({ skipped: true });
    expect(reportIncident).toHaveBeenCalledTimes(2);
    expect(sendBark).toHaveBeenCalledTimes(1);
    expect(raise).toHaveBeenCalledTimes(1);
  });
});
