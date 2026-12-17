import { describe, it, expect, beforeEach } from 'vitest';
import { runOpsCollector, __resetOpsCollectorForTest, CRONTAB_CMD_MMV } from '../ops-collector.js';
import { commandValue } from './fixtures/ops-collector-command-values.mjs';

function fakePool() {
  const queries = [];
  return {
    queries,
    query: async (sql, params) => { queries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params }); return { rows: [] }; },
  };
}
const LIST_OK = 'PID\tStatus\tLabel\n-\t0\tcom.cecelia.backup-db';
const PLIST_OK = '== /L/a.plist\n{"Label":"com.cecelia.backup-db","StartInterval":300}';

function fakeExec(map) {
  const calls = [];
  const fn = (cmd) => {
    calls.push(cmd);
    for (const [key, val] of Object.entries(map)) {
      if (cmd.includes(key)) {
        if (val instanceof Error) throw val;
        return val;
      }
    }
    return '';
  };
  fn.calls = calls;
  return fn;
}

beforeEach(() => __resetOpsCollectorForTest());

describe('runOpsCollector', () => {
  it.each([[0, '正常'], [1, '失败']])('四个来源各写心跳，launchd 退出码 %i 映射到排程状态 %s，保留人工维护列', async (exitCode, expectedStatus) => {
    const pool = fakePool();
    const exec = cmd => cmd === 'launchctl list'
      ? commandValue(cmd).replace('\t0\t', '\t' + exitCode + '\t')
      : commandValue(cmd);
    await runOpsCollector(pool, { exec, inContainer: false });
    const hb = pool.queries.filter((q) => q.sql.includes('INSERT INTO ops_source_heartbeats'));
    expect(hb.map(({ params }) => [params[0], params[1], params[3]])).toEqual([
      ['launchd', 'local', 'ok'], ['gha', 'github', 'ok'],
      ['crontab', 'mmv', 'ok'], ['crontab', 'us-vps', 'ok'],
    ]);
    expect(pool.queries.some((q) => q.sql.includes('ON CONFLICT (source, host_alias, name)'))).toBe(true);
    const schedule = pool.queries.find((q) => q.sql.includes('INSERT INTO ops_schedule_entries') && q.params[0] === 'launchd');
    expect(schedule.params.slice(9, 11)).toEqual([300, true]);
    expect(schedule.params[13]).toBe(expectedStatus);
    const setPart = schedule.sql.split('DO UPDATE SET')[1];
    for (const col of ['owner_manual', 'note_manual', 'tree_bucket_manual', 'journey_id', 'workflow_id', 'registered_via', 'ledger_status']) {
      expect(setPart).not.toContain(col);
    }
  });

  it('MMV crontab 超时记录失败心跳，其他来源仍正常采集', async () => {
    const pool = fakePool();
    const exec = (cmd) => {
      if (cmd === CRONTAB_CMD_MMV) throw Error('ssh: connect timeout');
      return commandValue(cmd);
    };
    const { results } = await runOpsCollector(pool, { exec, inContainer: false });
    expect(results.launchd.ok && results.gha.ok && results.crontab_usvps.ok).toBe(true);
    expect(results.crontab_mmv.ok).toBe(false);
    const hb = pool.queries.find((q) => q.sql.includes('ops_source_heartbeats') && q.params[1] === 'mmv');
    expect(hb.params.slice(3, 6)).toEqual(['unreachable', 'ssh_or_exec_failed', 'ssh: connect timeout']);
  });

  it('launchctl 解析出 0 行 = parse_error 不是空快照', async () => {
    const pool = fakePool();
    const exec = fakeExec({ 'launchctl list': 'PID\tStatus\tLabel\n' });
    const r = await runOpsCollector(pool, { exec, inContainer: false, now: Date.now() });
    expect(r.results.launchd.ok).toBe(false);
    expect(pool.queries.some((q) => q.params?.includes('parse_error'))).toBe(true);
    expect(pool.queries.some((q) => q.sql.includes('INSERT INTO ops_agents') && q.params?.includes('launchd'))).toBe(false);
  });

  it('模块自 gate：间隔内二次调用 skipped', async () => {
    const pool = fakePool();
    const exec = fakeExec({ 'launchctl list': LIST_OK, 'plutil': PLIST_OK, 'readlink': 'zoneinfo/America/Los_Angeles' });
    await runOpsCollector(pool, { exec, inContainer: false, now: 1000000000000 });
    const r2 = await runOpsCollector(pool, { exec, inContainer: false, now: 1000000000000 + 1000 });
    expect(r2.skipped).toBe(true);
  });

  it('快照缺席的 agent 标 offline 不删行', async () => {
    const pool = fakePool();
    const exec = fakeExec({ 'launchctl list': LIST_OK, 'plutil': PLIST_OK, 'readlink': 'zoneinfo/America/Los_Angeles' });
    await runOpsCollector(pool, { exec, inContainer: false, now: Date.now() });
    const off = pool.queries.find((q) => q.sql.includes("SET status='offline'"));
    expect(off).toBeTruthy();
    expect(off.sql).not.toContain('DELETE');
  });


});

/**
 * crontab 两条腿的落点守卫。
 *
 * 0921 连栽两次：
 *  ① 第一次：以为「buildHostCmd 逃出容器 = 到 us-vps 宿主」，实际
 *     CECELIA_HOST_EXEC_SSH 指向 MMV → 采到 MMV 的表却标 us-vps。
 *  ② 第二次（修①时）：us-vps 腿写了显式 `ssh root@172.17.0.1`，但仍然走了
 *     `run()` —— 它会再包一层 buildHostCmd，于是变成 ssh→MMV→ssh 172.17.0.1，
 *     而 MMV 的 docker 网关不是 us-vps。心跳报 unreachable。
 *
 * 两次都是「落点假设没人验」。这条守卫盯的是**实际发出的命令里，
 * us-vps 那条不许被 host 逃逸二次包装**。
 */
describe('crontab 两条腿的落点', () => {
  it('us-vps 腿不许被 host 逃逸二次包装（否则打到 MMV 的网关去）', async () => {
    const pool = fakePool();
    const fn = fakeExec({
      'hostname; crontab -l': 'ubuntu-s-1vcpu-1gb-sfo3-01\n*/3 * * * * /bin/true # d',
      'launchctl list': LIST_OK,
      'plist': PLIST_OK,
    });
    await runOpsCollector(pool, { exec: fn, inContainer: true, keyExistsFn: () => true });

    const usvps = fn.calls.filter((c) => c.includes('172.17.0.1'));
    expect(usvps.length, 'us-vps 腿根本没发命令').toBeGreaterThan(0);
    for (const c of usvps) {
      // buildHostCmd 的特征：把命令整体套进 `ssh ... <host-exec target> '...'`
      expect(
        c.startsWith('ssh -o BatchMode=yes'),
        `us-vps 腿被 host 逃逸包装了，实际发出：${c.slice(0, 120)}`,
      ).toBe(true);
      expect(c).not.toContain('host.docker.internal');
      expect(c).not.toContain('CECELIA_HOST_EXEC_SSH');
    }
  });

  it('mmv 腿必须走 host 逃逸（它的目标就是 MMV）', async () => {
    const pool = fakePool();
    const fn = fakeExec({
      'hostname; crontab -l': 'aad17-2.macminivault.com\n*/3 * * * * /bin/true # d',
      'launchctl list': LIST_OK,
      'plist': PLIST_OK,
    });
    await runOpsCollector(pool, { exec: fn, inContainer: true, keyExistsFn: () => true });
    const wrapped = fn.calls.filter((c) => c.includes('hostname; crontab -l') && !c.includes('172.17.0.1'));
    expect(wrapped.length, 'mmv 腿没发命令').toBeGreaterThan(0);
    expect(wrapped.some((c) => c.includes('-i ') && c.includes('StrictHostKeyChecking=no')),
      'mmv 腿没走 buildHostCmd 包装').toBe(true);
  });
});
