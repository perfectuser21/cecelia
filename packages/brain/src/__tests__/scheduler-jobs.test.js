import { describe, it, expect, vi, beforeEach } from "vitest";
import { makePool, schedulerBoundary } from './helpers/scheduler-jobs-fixture.js';
import { runNodeOnboardingJob } from '../node-onboarding/service.js';
import { runSchedulerJobsOnce, JOBS, SENTINEL_KEY_PREFIX } from '../scheduler-jobs.js';
import * as schedulerJobsModule from '../scheduler-jobs.js';
import { runPhoneRpaDispatch } from '../lib/phone-rpa-dispatch.js';
import { scheduleDailyBackup } from '../daily-backup-scheduler.js';
import { maybeRunLedgerHygiene } from '../ledger-hygiene.js';
import { runCaptureTriage } from '../capture-triage.js';
import { runConversationCapture } from '../conversation-capture.js';
import { runReceiptCollector } from '../receipt-collector.js';
import { runLaunchdPatrol } from '../launchd-patrol.js';
import { runPostdeployVerifier } from '../postdeploy-verifier.js';
import { runDirectoryJob } from '../projection/directory-job.js';
it('手机独立派发注册30s节奏且不被串行慢job阻塞', () => {
  const job = JOBS.find(row => row.name === 'phone-rpa-dispatch');
  expect(job).toMatchObject({ needsPool: true, cadence: { everySec: 30 }, handler: runPhoneRpaDispatch });
  expect(schedulerJobsModule.COMPLETION_JOBS).toContain(job);
  expect(schedulerJobsModule.SERIAL_JOBS).not.toContain(job);
});
it('不再轮询验签，Toonflow 交付保留独立调度', () => {
  const names = JOBS.map(job => job.name);
  expect(names).not.toContain('registered-coding-qa');
  expect(names).not.toContain('toonflow-managed-qa');
  const job = JOBS.find(row => row.name === 'toonflow-managed-delivery');
  expect(job).toMatchObject({ needsPool: true, cadence: { everySec: 30 } });
  expect(schedulerJobsModule.COMPLETION_JOBS).toContain(job);
  expect(schedulerJobsModule.SERIAL_JOBS).not.toContain(job);
});
describe('scheduler-jobs 注册表', () => {
  it('定时任务派到仓库发现实际 handler', async () => {
    const { runRepositoryDiscovery } = await import('../cron/repository-discovery.js');
    const job = JOBS.find(item => item.name === 'owned-repository-discovery');
    expect(job).toMatchObject({needsPool: true, cadence: {everySec: 3600}});
    const pool = makePool();
    await runSchedulerJobsOnce(pool, [job]);
    expect(runRepositoryDiscovery).toHaveBeenCalledWith(pool);
  });

  it('实际默认轮仅保留镜像Janitor，不访问退役缓存HTTP入口', async () => {
    const { runImageRetentionJanitor } = await import('../image-retention-scheduler.js');
    const pool = makePool();
    const results = await runSchedulerJobsOnce(pool);
    expect(results.some(row => row.name === 'preview-owned-cache-janitor')).toBe(false);
    expect(results.some(row => row.name === 'us-brain-image-janitor')).toBe(true);
    expect(runImageRetentionJanitor).toHaveBeenCalled();
  });

  it('退役 Claude worker 池不再注册周期派发任务', () => {
    expect(JOBS.map(job => job.name)).not.toContain('worker-pool-dispatch');
  });

  it('目录投影job隔离外部边界并准确传递同一pool', async () => {
    const pool = makePool();
    const job = JOBS.find(row => row.name === 'notion-directory');
    expect(job?.needsPool).toBe(true);
    const results = await runSchedulerJobsOnce(pool, [job]);
    expect(runDirectoryJob).toHaveBeenCalledTimes(1);
    expect(runDirectoryJob).toHaveBeenCalledWith(pool);
    expect(runDirectoryJob.mock.calls[0][0]).toBe(pool);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ name: 'notion-directory', ok: true });
  });
  it('目录投影逐项失败时哨兵和运行账真实标记失败', async () => {
    const pool = makePool();
    runDirectoryJob.mockResolvedValueOnce({status: 'failed', failed: 13, errors: [{code: '目录单轮预算耗尽'}]});
    const [result] = await runSchedulerJobsOnce(pool, [JOBS.find(row => row.name === 'notion-directory')]);
    expect(result).toMatchObject({ok: false});
    expect(result.error).toContain('目录单轮预算耗尽');
    const sentinel = pool.query.mock.calls.find(([, args]) => args?.[0] === `${SENTINEL_KEY_PREFIX}notion-directory`);
    expect(JSON.parse(sentinel[1][1])).toMatchObject({ok: false});
    const run = pool.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO runs'));
    expect(run[1][4]).toBe('fail');
  });

  it.each([{skipped: true, reason: 'interval'}, {status: 'partial', failed: 0}, {status: 'batch_verified', failed: 0}])(
    '目录投影非失败结果保留成功语义：%o', async value => {
      const pool = makePool();
      runDirectoryJob.mockResolvedValueOnce(value);
      const [result] = await runSchedulerJobsOnce(pool, [JOBS.find(row => row.name === 'notion-directory')]);
      expect(result.ok).toBe(true);
    },
  );
  it.each([
    { pushed: 1, errors: 1 },
    { ok: false, error: 'owned remote capture failure' },
  ])('会话采集部分失败不能被scheduler记作成功：%o', async captureResult => {
    const pool = makePool();
    runConversationCapture.mockResolvedValueOnce(captureResult);
    const job = JOBS.find(row => row.name === 'conversation-capture');
    const [result] = await runSchedulerJobsOnce(pool, [job]);
    expect(runConversationCapture).toHaveBeenCalledWith(pool);
    expect(result).toMatchObject({ name: 'conversation-capture', ok: false });
    const sentinel = pool.query.mock.calls.find(([, args]) => args?.[0] === `${SENTINEL_KEY_PREFIX}conversation-capture`);
    expect(JSON.parse(sentinel[1][1])).toMatchObject({ ok: false });
    const run = pool.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO runs'));
    expect(run[1][4]).toBe('fail');
  });

  it('节点接入对账使用数据库连接并保留 handler 结果', async () => {
    const pool = makePool();
    const job = JOBS.find(row => row.name === 'node-onboarding');
    expect(job?.needsPool).toBe(true);
    await runSchedulerJobsOnce(pool, [job]);
    expect(runNodeOnboardingJob).toHaveBeenCalledWith(pool);
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('JOBS 保留会话采集，不再运行退役的旧议题对话归档', () => {
    const names = JOBS.map((j) => j.name);
    expect(names).toContain('triage-officer-rank');
    expect(names).toContain('triage-officer-15min');
    expect(names).not.toContain('conversation-ttl-archiver');
    expect(names).toContain('conversation-capture');
    // G1 刀2：模型账号配额采集必须挂在调度表里（PR #5411 只导出未注册，生产表恒空——2026-09-19 实证）
    expect(names).toContain('ops-model-accounts-collector');
    expect(names).toContain('backbone-contract-sync');
    expect(names.indexOf('ops-model-accounts-collector')).toBeGreaterThan(names.indexOf('ops-collector'));
  });

  // 闹钟总账（任务 fe10d1a0，决策 9e9d90b6）：新增定时只能经本表注册，且必须结构化声明"多久响一次"。
  // 漏声明 = 总账「多久响一次」列留空、活性尺子对不上；重名 = 总账唯一键 (source,host,label) 互相覆盖。
  it('每个 JOB 声明结构化 cadence（everySec 或 cron+tz），name 唯一', () => {
    const names = JOBS.map((j) => j.name);
    expect(new Set(names).size).toBe(names.length);
    for (const j of JOBS) {
      const c = j.cadence;
      expect(c, `${j.name} 缺 cadence`).toBeTruthy();
      if (c.everySec !== undefined) {
        expect(Number.isFinite(c.everySec) && c.everySec > 0, `${j.name}.cadence.everySec`).toBe(true);
        expect(c.cron, `${j.name} 不能同时声明 everySec 与 cron`).toBeUndefined();
      } else {
        expect(typeof c.cron, `${j.name}.cadence 须是 everySec 或 cron`).toBe('string');
        expect(c.cron.trim().split(/\s+/), `${j.name} cron 须五段`).toHaveLength(5);
        expect(typeof c.tz, `${j.name} cron 必须带 tz`).toBe('string');
      }
    }
  });

  // 任务 1b3c0000：技能工厂看板，调度器每 60s 调、handler 自 gate 5 分钟
  it('JOBS 注册了 skill-factory-board（挨着 runs-notion-push、needsPool、handler 真接线）', async () => {
    const { runSkillFactoryBoardPush } = await import('../skill-factory-board.js');
    const names = JOBS.map((j) => j.name);
    const j = JOBS.find((x) => x.name === 'skill-factory-board');
    expect(j).toBeTruthy();
    expect(j.cadence.everySec).toBe(60);
    expect(j.needsPool).toBe(true);
    expect(names.indexOf('skill-factory-board')).toBe(names.indexOf('runs-notion-push') + 1);
    const pool = makePool();
    await runSchedulerJobsOnce(pool, [j]);
    expect(runSkillFactoryBoardPush).toHaveBeenCalledWith(pool);
  });

  // 决策 9ec7a010：runs 投影到 Notion「最近执行」库，每 2 分钟；库未注册时 handler 安静跳过
  it('JOBS 注册了 runs-notion-push（120 秒、needsPool、挨着 ops-collector、handler 真接线）', async () => {
    const { runRunsNotionPush } = await import('../runs-notion-projection.js');
    const names = JOBS.map((j) => j.name);
    const j = JOBS.find((x) => x.name === 'runs-notion-push');
    expect(j).toBeTruthy();
    expect(j.cadence.everySec).toBe(120);
    expect(j.needsPool).toBe(true);
    expect(j.timeoutMs).toBe(110_000);
    expect(names.indexOf('runs-notion-push')).toBe(names.indexOf('ops-collector') + 1);
    const pool = makePool();
    await runSchedulerJobsOnce(pool, [j]);
    expect(runRunsNotionPush).toHaveBeenCalledWith(pool);
  });

  // 派发总闸 H（任务 865b502c）：旁路动作扫描 + 按天汇总，调度器每 60s 调、handler 自 gate 5 分钟
  it('JOBS 注册了 bypass-audit（挨着 skill-factory-board、needsPool、handler 真接线）', async () => {
    const { runBypassAudit } = await import('../bypass-audit.js');
    const names = JOBS.map((j) => j.name);
    const j = JOBS.find((x) => x.name === 'bypass-audit');
    expect(j).toBeTruthy();
    expect(j.cadence.everySec).toBe(300);
    expect(j.needsPool).toBe(true);
    expect(names.indexOf('bypass-audit')).toBe(names.indexOf('skill-factory-board') + 1);
    const pool = makePool();
    await runSchedulerJobsOnce(pool, [j]);
    expect(runBypassAudit).toHaveBeenCalledWith(pool);
  });

  // PR3 补充五：秋米设备任务改成派生子任务后，父 qiumi_task 挂在 blocked 且 blocked_until 为 NULL——
  // 自动解闸器捞不到它，这个 job 是唯一的放行方。没注册 = 每条设备任务的父行永远挂着，
  // 中文表里永远停在「进行中」。
  it('JOBS 注册了 qiumi-device-reconcile（设备子任务终态回写父任务）', () => {
    const j = JOBS.find((x) => x.name === 'qiumi-device-reconcile');
    expect(j).toBeTruthy();
    expect(j.needsPool).toBe(true);
    expect(typeof j.handler).toBe('function');
  });

  // 任务 5cdbd52a：script_run 的收割者。没注册 = 脚本步派出去永远没人读 .exit，任务永远 in_progress。
  it('JOBS 注册了 script-reaper（needsPool、在 scheduler-liveness 之前、handler 真接线 legacy收割）', async () => {
    const { reapLegacyScriptRuns } = await import('../script-executor.js');
    const names = JOBS.map((j) => j.name);
    const j = JOBS.find((x) => x.name === 'script-reaper');
    expect(j).toBeTruthy();
    expect(j.needsPool).toBe(true);
    expect(j.timeoutMs).toBeLessThanOrEqual(5 * 60 * 1000);
    expect(names.indexOf('script-reaper')).toBeLessThan(names.indexOf('scheduler-liveness'));
    const pool = makePool();
    await runSchedulerJobsOnce(pool, [j]);
    expect(reapLegacyScriptRuns).toHaveBeenCalledWith(pool);
  });

  // 任务 8aa79219：owner_decision「到期按默认走」的执行者。没注册 = 协议承诺无人兑现，不可逆决策永卡、可逆决策不走默认。
  it('JOBS 注册了 owner-decision-deadline（needsPool、声明活性尺子、在 scheduler-liveness 之前、handler 真接线）', async () => {
    const { runOwnerDecisionDeadline } = await import('../owner-decision-deadline.js');
    const names = JOBS.map((j) => j.name);
    const j = JOBS.find((x) => x.name === 'owner-decision-deadline');
    expect(j).toBeTruthy();
    expect(j.needsPool).toBe(true);
    expect(j.livenessIntervalSec).toBe(60);
    expect(j.timeoutMs).toBeLessThanOrEqual(5 * 60 * 1000);
    expect(String(j.description)).toContain('owner_decision');
    expect(names.indexOf('owner-decision-deadline')).toBeLessThan(names.indexOf('scheduler-liveness'));
    const pool = makePool();
    await runSchedulerJobsOnce(pool, [j]);
    expect(runOwnerDecisionDeadline).toHaveBeenCalledWith(pool);
  });

  // 任务 3d0db274：recurring_tasks 定时引擎自 2026-05 停摆，根因之一是 checkRecurringTasks 只挂在
  // 废弃的 tick-runner.executeTick，现役调度表里没有它。没注册 = 主理人排的定时单永远不出实例。
  it('JOBS 注册了 recurring-tasks（needsPool、在 scheduler-liveness 之前、handler 真接线 runRecurringTasksJob）', async () => {
    const { runRecurringTasksJob } = await import('../recurring.js');
    const names = JOBS.map((j) => j.name);
    const j = JOBS.find((x) => x.name === 'recurring-tasks');
    expect(j).toBeTruthy();
    expect(j.needsPool).toBe(true);
    expect(j.timeoutMs).toBeLessThanOrEqual(5 * 60 * 1000);
    expect(names.indexOf('recurring-tasks')).toBeLessThan(names.indexOf('scheduler-liveness'));
    const pool = makePool();
    await runSchedulerJobsOnce(pool, [j]);
    expect(runRecurringTasksJob).toHaveBeenCalledWith(pool);
  });

  // 任务 309d864c：P1/P2 汇总自 2026-05 从未发出（生产 last_p1_flush/last_p2_flush 均为 null），根因之一
  // 是 flushAlertsIfNeeded 只挂在废弃的 tick-runner.executeTick，现役调度表里没有它。
  it('JOBS 注册了 alerting-flush（在 scheduler-liveness 之前、handler 真接线 flushAlertsIfNeeded）', async () => {
    const { flushAlertsIfNeeded } = await import('../alerting.js');
    const names = JOBS.map((j) => j.name);
    const j = JOBS.find((x) => x.name === 'alerting-flush');
    expect(j).toBeTruthy();
    expect(j.timeoutMs).toBeLessThanOrEqual(5 * 60 * 1000);
    expect(names.indexOf('alerting-flush')).toBeLessThan(names.indexOf('scheduler-liveness'));
    const pool = makePool();
    const [r] = await runSchedulerJobsOnce(pool, [j]);
    expect(flushAlertsIfNeeded).toHaveBeenCalledTimes(1);
    expect(r.ok).toBe(true);
  });

  it('JOBS 注册了 skill-inventory-sync（needsPool、200s 超时、在 skill-dist-drift 之后且在 scheduler-liveness 之前、handler 真接线）', async () => {
    const names = JOBS.map((j) => j.name);
    const j = JOBS.find((x) => x.name === 'skill-inventory-sync');
    expect(j).toBeTruthy();
    expect(j.needsPool).toBe(true);
    expect(j.timeoutMs).toBe(200_000);
    expect(names.indexOf('skill-inventory-sync')).toBeGreaterThan(names.indexOf('skill-dist-drift'));
    expect(names.indexOf('skill-inventory-sync')).toBeLessThan(names.indexOf('scheduler-liveness'));
    const { runSkillInventorySync } = await import('../skill-inventory-sync.js');
    const pool = makePool();
    await runSchedulerJobsOnce(pool, [j]);
    expect(runSkillInventorySync).toHaveBeenCalled();
  });

  it('JOBS 注册了 skill-registry-projection（needsPool、在 skill-inventory-sync 之后且在 scheduler-liveness 之前、handler 真接线）', async () => {
    const names = JOBS.map((j) => j.name);
    const j = JOBS.find((x) => x.name === 'skill-registry-projection');
    expect(j).toBeTruthy();
    expect(j.needsPool).toBe(true);
    expect(names.indexOf('skill-registry-projection')).toBeGreaterThan(names.indexOf('skill-inventory-sync'));
    expect(names.indexOf('skill-registry-projection')).toBeLessThan(names.indexOf('scheduler-liveness'));
    const { runSkillRegistryProjection } = await import('../skill-registry-projection.js');
    const pool = makePool();
    await runSchedulerJobsOnce(pool, [j]);
    expect(runSkillRegistryProjection).toHaveBeenCalled();
  });

  it('JOBS 注册了 workflow-run-lost-deadline（needsPool、在 scheduler-liveness 之前、handler 真接线 runWorkflowRunLostDeadline）', async () => {
    const { runWorkflowRunLostDeadline } = await import('../workflow-run-lost-deadline.js');
    const names = JOBS.map((j) => j.name);
    const j = JOBS.find((x) => x.name === 'workflow-run-lost-deadline');
    expect(j).toBeDefined();
    expect(j.needsPool).toBe(true);
    expect(j.description).toMatch(/lost_deadline/);
    expect(names.indexOf('workflow-run-lost-deadline')).toBeLessThan(names.indexOf('scheduler-liveness'));
    const pool = makePool();
    await runSchedulerJobsOnce(pool, [j]);
    expect(runWorkflowRunLostDeadline).toHaveBeenCalledWith(pool);
  });

  it('JOBS 注册了 commander-watchdog 与 workflow-trend-bark（needsPool、在 scheduler-liveness 之前、handler 真接线）', async () => {
    const { runCommanderWatchdog, runWorkflowTrendBark } = await import('../commander-watchdog.js');
    const names = JOBS.map((j) => j.name);
    for (const [name, fn] of [['commander-watchdog', runCommanderWatchdog], ['workflow-trend-bark', runWorkflowTrendBark]]) {
      const j = JOBS.find((x) => x.name === name);
      expect(j, name).toBeDefined();
      expect(j.needsPool).toBe(true);
      expect(names.indexOf(name)).toBeLessThan(names.indexOf('scheduler-liveness'));
      const pool = makePool();
      await runSchedulerJobsOnce(pool, [j]);
      expect(fn).toHaveBeenCalledWith(pool);
    }
    expect(JOBS.find((x) => x.name === 'commander-watchdog').description).toMatch(/心跳/);
    expect(JOBS.find((x) => x.name === 'workflow-trend-bark').description).toMatch(/Bark/);
  });

  it('注册 scheduler-liveness 且排在 JOBS 末尾，把 JOBS 自身注入 handler（不 import 成环）', async () => {
    const { runSchedulerLiveness } = await import('../ops-scheduler-liveness.js');
    const names = JOBS.map((j) => j.name);
    expect(names[names.length - 1]).toBe('scheduler-liveness');
    const pool = makePool();
    await runSchedulerJobsOnce(pool, JOBS.filter((j) => j.name === 'scheduler-liveness'));
    expect(runSchedulerLiveness).toHaveBeenCalledWith(pool, expect.objectContaining({ jobs: JOBS, self: 'scheduler-liveness' }));
  });

  it('触达监控保留五分钟调度且不再登记旧网关守卫', () => {
    expect(JOBS.filter(j => j.name === 'openclaw-guards')).toHaveLength(0);
    const jobs = JOBS.filter(j => j.name === 'outreach-health');
    expect(jobs).toHaveLength(1);
    expect(jobs[0].cadence).toEqual({ everySec: 300 });
  });

  it('runSchedulerJobsOnce 调用全部 job，needsPool 决定传参', async () => {
    const { runOpsCollector } = await import('../ops-collector.js');
    const { runOutreachHealth } = await import('../outreach-health.js');
    const pool = makePool();
    const results = await runSchedulerJobsOnce(pool);
    expect(runOpsCollector).toHaveBeenCalledWith(pool);
    expect(runOutreachHealth).toHaveBeenCalledWith(pool, expect.objectContaining({ raiseFn: expect.any(Function) }));
    expect(scheduleDailyBackup).toHaveBeenCalledWith(pool);
    expect(maybeRunLedgerHygiene).toHaveBeenCalledWith(pool);
    expect(runCaptureTriage).toHaveBeenCalledWith(pool);
    expect(runReceiptCollector).toHaveBeenCalledWith(pool);
    expect(runLaunchdPatrol).toHaveBeenCalledWith();
    expect(runPostdeployVerifier).toHaveBeenCalledWith(pool);
    expect(results).toHaveLength(JOBS.length);
    expect(results.every((r) => r.ok)).toBe(true);
  });

  it('单 job reject 不影响其余 job，且结果记录 ok:false', async () => {
    const pool = makePool();
    scheduleDailyBackup.mockRejectedValueOnce(new Error('boom'));
    const results = await runSchedulerJobsOnce(pool);
    expect(results.find((r) => r.name === 'daily-backup')).toMatchObject({ ok: false, error: 'boom' });
    expect(results.filter((r) => r.name !== 'daily-backup').every((r) => r.ok)).toBe(true);
    expect(results).toHaveLength(JOBS.length);
  });

  it('handler 永挂时按 timeoutMs 标记 timedOut 并继续', async () => {
    const pool = makePool();
    const hangJobs = [
      { name: 'hang', needsPool: false, timeoutMs: 10, handler: () => new Promise(() => {}) },
      { name: 'after', needsPool: false, timeoutMs: 1000, handler: vi.fn().mockResolvedValue('ok') },
    ];
    const results = await runSchedulerJobsOnce(pool, hangJobs);
    expect(results[0]).toMatchObject({ name: 'hang', ok: false, timedOut: true });
    expect(results[1].ok).toBe(true);
  });

  it('哨兵用 ON CONFLICT upsert 写 working_memory，key 带前缀', async () => {
    const pool = makePool();
    await runSchedulerJobsOnce(pool);
    const sentinelCalls = pool.query.mock.calls.filter(([sql]) => sql.includes('working_memory') && sql.includes('ON CONFLICT'));
    expect(sentinelCalls).toHaveLength(JOBS.length);
    const backupCall = sentinelCalls.find(([, params]) => params[0] === `${SENTINEL_KEY_PREFIX}daily-backup`);
    expect(backupCall[0]).toMatch(/ON CONFLICT \(key\) DO UPDATE/);
    const payload = JSON.parse(backupCall[1][1]);
    expect(payload).toHaveProperty('at');
    expect(payload).toHaveProperty('ok');
  });

  it('哨兵写入失败不影响 job 结果也不抛', async () => {
    const pool = { query: vi.fn().mockRejectedValue(new Error('db down')) };
    const results = await runSchedulerJobsOnce(pool);
    expect(results).toHaveLength(JOBS.length);
    expect(results.every((r) => r.ok)).toBe(true);
  });

  it('handler 返回 liveness_at → 哨兵 record 原样带上（活性只认 handler 自报的完成时刻）', async () => {
    const pool = makePool();
    const jobs = [
      { name: 'self-report', needsPool: false, timeoutMs: 1000, handler: vi.fn().mockResolvedValue({ loop: 'running', liveness_at: '2026-09-24T02:00:00.000Z' }) },
      { name: 'plain', needsPool: false, timeoutMs: 1000, handler: vi.fn().mockResolvedValue({ ok: true }) },
    ];
    await runSchedulerJobsOnce(pool, jobs);
    const rec = (name) => JSON.parse(pool.query.mock.calls.find(([sql, p]) => sql.includes('working_memory') && p[0] === `${SENTINEL_KEY_PREFIX}${name}`)[1][1]);
    expect(rec('self-report')).toMatchObject({ ok: true, liveness_at: '2026-09-24T02:00:00.000Z' });
    expect(rec('plain')).not.toHaveProperty('liveness_at');
  });

  it('notion-gtd-sync 声明 livenessIntervalSec=30（内层 30s 循环的尺子）', () => {
    const job = JOBS.find((j) => j.name === 'notion-gtd-sync');
    expect(job.livenessIntervalSec).toBe(30);
  });

  it('liveness_at 非 string（null / Date / number）不透传进哨兵 record', async () => {
    const pool = makePool();
    const jobs = [
      { name: 'null-at', needsPool: false, timeoutMs: 1000, handler: vi.fn().mockResolvedValue({ liveness_at: null }) },
      { name: 'date-at', needsPool: false, timeoutMs: 1000, handler: vi.fn().mockResolvedValue({ liveness_at: new Date() }) },
      { name: 'num-at', needsPool: false, timeoutMs: 1000, handler: vi.fn().mockResolvedValue({ liveness_at: 1758675600000 }) },
    ];
    await runSchedulerJobsOnce(pool, jobs);
    const rec = (name) => JSON.parse(pool.query.mock.calls.find(([sql, p]) => sql.includes('working_memory') && p[0] === `${SENTINEL_KEY_PREFIX}${name}`)[1][1]);
    for (const name of ['null-at', 'date-at', 'num-at']) expect(rec(name)).not.toHaveProperty('liveness_at');
  });
});

it('默认调度完整一轮只消费注入pool，不触canonical DB/网络/子进程', async () => {
  vi.clearAllMocks();
  await runSchedulerJobsOnce(makePool());
  await new Promise(resolve => setImmediate(resolve));
  expect(schedulerBoundary.db).not.toHaveBeenCalled();
  expect(schedulerBoundary.network).not.toHaveBeenCalled();
  expect(schedulerBoundary.process).not.toHaveBeenCalled();
});


it.each([
  ['factory-cycle', '../lib/factory-cycle.js', 'runFactoryCycle'],
  ['credential-freshness', '../credential-freshness.js', 'maybeRunCredentialFreshness'],
  ['seven-ring-audit', '../seven-ring-audit.js', 'runSevenRingAuditJob'],
  ['crystal-judge', '../crystal-judge.js', 'maybeRunCrystalJudge'],
  ['ledger-hygiene', '../ledger-hygiene.js', 'maybeRunLedgerHygiene'],
  ['ops-notion-push', '../notion-push-sync.js', 'runOpsNotionPush'],
  ['ops-notion-ingest', '../ops-notion-ingest.js', 'runOpsNotionIngest'],
])('现役 %s 从真实调度入口取得同一连接并留哨兵', async (name, module, exported) => {
  vi.clearAllMocks();
  const handler = (await import(module))[exported];
  const pool = makePool();
  const job = JOBS.find(row => row.name === name);
  expect(job).toBeDefined();
  const [result] = await runSchedulerJobsOnce(pool, [job]);
  expect(handler).toHaveBeenCalledTimes(1);
  expect(handler.mock.calls[0][0]).toBe(pool);
  expect(result).toMatchObject({ name, ok: true });
  const sentinel = pool.query.mock.calls.find(([, args]) => args?.[0] === `${SENTINEL_KEY_PREFIX}${name}`);
  expect(JSON.parse(sentinel[1][1])).toMatchObject({ ok: true });
});


it('真实默认调度退役六类自主活动，仍执行任务、核验、Notion与恢复并留哨兵', async () => {
  vi.clearAllMocks();
  const pool = makePool();
  const results = await runSchedulerJobsOnce(pool);
  const retired = ['arch-review', 'ci-patrol', 'line-dreaming', 'battle-report', 'morning-cockpit-bark', 'acceptance-aging'];
  for (const name of retired) {
    expect(JOBS.find(job => job.name === name), name).toBeUndefined();
    expect(results.find(result => result.name === name), name).toBeUndefined();
    expect(pool.query.mock.calls.some(([, args]) => args?.[0] === `${SENTINEL_KEY_PREFIX}${name}`), name).toBe(false);
  }
  const active = [
    ['recurring-tasks', '../recurring.js', 'runRecurringTasksJob'],
    ['postdeploy-verifier', '../postdeploy-verifier.js', 'runPostdeployVerifier'],
    ['notion-directory', '../projection/directory-job.js', 'runDirectoryJob'],
    ['workflow-run-lost-deadline', '../workflow-run-lost-deadline.js', 'runWorkflowRunLostDeadline'],
  ];
  for (const [name, module, exported] of active) {
    const handler = (await import(module))[exported];
    expect(handler, name).toHaveBeenCalledWith(pool);
    expect(results.find(result => result.name === name), name).toMatchObject({ ok: true });
    const sentinel = pool.query.mock.calls.find(([, args]) => args?.[0] === `${SENTINEL_KEY_PREFIX}${name}`);
    expect(JSON.parse(sentinel[1][1]), name).toMatchObject({ ok: true });
  }
  expect(results).toHaveLength(JOBS.length);
});

it('默认调度轮不再消费旧OpenClaw采集/补账，现役Notion与手机审计继续执行', async () => {
  const pool = makePool();
  const results = await runSchedulerJobsOnce(pool, JOBS);
  const invoked = results.map(row => row.name);
  expect(invoked).not.toContain('openclaw-run-ingest');
  expect(invoked).not.toContain('feishu-task-ledger');
  expect(invoked).toContain('notion-gtd-sync');
  expect(invoked).toContain('bypass-audit');
  const { gtdSyncJobHandler } = await import('../notion-gtd-sync.js');
  const { runBypassAudit } = await import('../bypass-audit.js');
  expect(gtdSyncJobHandler).toHaveBeenCalledWith(pool);
  expect(runBypassAudit).toHaveBeenCalledWith(pool);
  expect(schedulerBoundary.process).not.toHaveBeenCalled();
  expect(schedulerBoundary.network).not.toHaveBeenCalled();
});
