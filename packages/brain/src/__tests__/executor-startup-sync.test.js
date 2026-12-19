/**
 * Test: syncOrphanTasksOnStartup requeue 行为
 *
 * DoD 映射：
 * - 可重试孤儿（watchdog_retry_count=0, no error_message）→ status='queued'
 * - 超重试限制（watchdog_retry_count >= QUARANTINE_AFTER_KILLS）→ status='failed'
 * - 已有 error_message 的孤儿 → status='failed'
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getDmesgInfo } from '../platform-utils.js';

// Mock 所有 executor.js 的外部依赖（无 DB 模式）
const mockQuery = vi.fn();
vi.mock('../db.js', () => ({
  default: { query: mockQuery }
}));

vi.mock('../task-updater.js', () => ({
  updateTaskStatus: vi.fn(),
  updateTaskProgress: vi.fn()
}));

vi.mock('child_process', () => ({
  spawn: vi.fn(),
  execSync: vi.fn(() => '')
}));

vi.mock('fs/promises', () => ({
  writeFile: vi.fn(),
  mkdir: vi.fn()
}));

vi.mock('fs', () => ({
  readFileSync: vi.fn(() => 'SwapTotal: 0\nSwapFree: 0'),
  existsSync: vi.fn(() => false)
}));

vi.mock('../task-router.js', () => ({
  getTaskLocation: vi.fn(() => 'us')
}));

vi.mock('../trace.js', () => ({
  traceStep: vi.fn(),
  LAYER: { EXECUTOR: 'executor' },
  STATUS: { START: 'start', SUCCESS: 'success' },
  EXECUTOR_HOSTS: { US: 'us', HK: 'hk' }
}));

vi.mock('../event-bus.js', () => ({
  emit: vi.fn()
}));

vi.mock('../auto-learning.js', () => ({
  processExecutionAutoLearning: vi.fn()
}));

vi.mock('../platform-utils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    listProcessesWithPpid: vi.fn(() => []),
    listProcessesWithElapsed: vi.fn(() => []),
    getMacOSMemoryPressure: vi.fn(() => 0),
    getAvailableMemoryMB: vi.fn(() => 8000),
    calculatePhysicalCapacity: vi.fn(() => 4),
    countClaudeProcesses: vi.fn(() => 0),
    sampleCpuUsage: vi.fn(() => 0),
    getSwapUsedPct: vi.fn(() => 0),
    getDmesgInfo: vi.fn(() => ''),
  };
});

describe('syncOrphanTasksOnStartup requeue 行为', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('可重试孤儿（watchdog_retry_count=0, no error_message）→ requeue', async () => {
    // SELECT in_progress tasks — 返回一个可重试孤儿（有 run_id，走普通孤儿检测路径）
    mockQuery
      .mockResolvedValueOnce({
        rows: [{
          id: 'retryable-orphan-1',
          title: 'retryable task',
          payload: { current_run_id: 'run-retryable-1', watchdog_retry_count: 0 },
          started_at: new Date().toISOString(),
          error_message: null,
        }]
      });

    // checkExitReason 内部查询，以及 requeue UPDATE，都返回空
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

    const { syncOrphanTasksOnStartup } = await import('../executor.js');
    const result = await syncOrphanTasksOnStartup();

    // 验证返回值包含 requeued 计数
    expect(result.requeued).toBe(1);
    expect(result.orphans_fixed).toBe(0);

    // 找到 status='queued' 的 UPDATE 调用
    const requeueCall = mockQuery.mock.calls.find(
      call => typeof call[0] === 'string' && call[0].includes("status = 'queued'")
    );
    expect(requeueCall).toBeTruthy();

    const params = requeueCall[1];
    // $2 = error_message
    expect(params[1]).toBe('requeued after brain restart');
    // $3 = payload patch（watchdog_retry_count 递增到 1）
    const payloadPatch = JSON.parse(params[2]);
    expect(payloadPatch.watchdog_retry_count).toBe(1);
  });

  it('超重试限制（watchdog_retry_count >= 2）→ status=failed', async () => {
    // SELECT in_progress tasks — 返回一个已超重试限制的孤儿（有 run_id，走普通孤儿检测路径）
    mockQuery
      .mockResolvedValueOnce({
        rows: [{
          id: 'exhausted-orphan-1',
          title: 'exhausted task',
          payload: { current_run_id: 'run-exhausted-1', watchdog_retry_count: 2 },
          started_at: new Date().toISOString(),
          error_message: null,
        }]
      });

    // checkExitReason 内部查询以及 failed UPDATE
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

    const { syncOrphanTasksOnStartup } = await import('../executor.js');
    const result = await syncOrphanTasksOnStartup();

    expect(result.orphans_fixed).toBe(1);
    expect(result.requeued).toBe(0);

    // 验证没有 status='queued' 的 UPDATE
    const requeueCall = mockQuery.mock.calls.find(
      call => typeof call[0] === 'string' && call[0].includes("status = 'queued'")
    );
    expect(requeueCall).toBeUndefined();

    // 验证有 status='failed' 的 UPDATE
    const failedCall = mockQuery.mock.calls.find(
      call => typeof call[0] === 'string' && call[0].includes("status = 'failed'")
    );
    expect(failedCall).toBeTruthy();
  });

  it('已有 error_message 的孤儿 → status=failed', async () => {
    // SELECT in_progress tasks — 已有 error_message（说明之前已知失败，有 run_id）
    mockQuery
      .mockResolvedValueOnce({
        rows: [{
          id: 'pre-error-orphan-1',
          title: 'pre-error task',
          payload: { current_run_id: 'run-pre-error-1', watchdog_retry_count: 0 },
          started_at: new Date().toISOString(),
          error_message: 'previous failure reason',
        }]
      });

    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

    const { syncOrphanTasksOnStartup } = await import('../executor.js');
    const result = await syncOrphanTasksOnStartup();

    expect(result.orphans_fixed).toBe(1);
    expect(result.requeued).toBe(0);

    // 验证没有 status='queued' 的 UPDATE
    const requeueCall = mockQuery.mock.calls.find(
      call => typeof call[0] === 'string' && call[0].includes("status = 'queued'")
    );
    expect(requeueCall).toBeUndefined();
  });

  // 场景2：OOM/kill 标记的孤儿仍保持 failed，error_details 包含 OOM 原因
  it('场景2：OOM 孤儿（超重试限制 + dmesg OOM 信号）→ status=failed，error_details.reason 为 oom_likely', async () => {
    // 让 dmesg 返回 OOM 信号，checkExitReason 会检测到 oom_likely
    getDmesgInfo.mockReturnValueOnce('Out of memory: Kill process 1234 (node)\nKilled');

    mockQuery
      .mockResolvedValueOnce({
        rows: [{
          id: 'oom-orphan-1',
          title: 'OOM killed task',
          payload: { current_run_id: 'run-oom-1', watchdog_retry_count: 2 },
          started_at: new Date().toISOString(),
          error_message: null,
        }]
      });

    // checkExitReason 内部查询 + failed UPDATE
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });

    const { syncOrphanTasksOnStartup } = await import('../executor.js');
    const result = await syncOrphanTasksOnStartup();

    expect(result.orphans_fixed).toBe(1);
    expect(result.requeued).toBe(0);

    // 验证 UPDATE 设置了 status='failed'
    const failedCall = mockQuery.mock.calls.find(
      call => typeof call[0] === 'string' && call[0].includes("status = 'failed'")
    );
    expect(failedCall).toBeTruthy();

    // 验证 error_details.reason 为 oom 相关（oom_killed 或 oom_likely）
    // finalizeTask 参数形状：[id, error_message, payload 合并 JSON]（id 恒为 $1）
    const payloadPatch = JSON.parse(failedCall[1][2]);
    expect(['oom_killed', 'oom_likely']).toContain(payloadPatch.error_details.reason);
  });

  // 场景3：并发重启时无重复 requeue（SELECT WHERE status=in_progress 幂等保护）
  it('场景3：第二次调用 SELECT 返回空（任务已 queued）→ 不重复 requeue', async () => {
    const { syncOrphanTasksOnStartup } = await import('../executor.js');

    // 第一次调用：有一个可重试孤儿 → requeued=1
    mockQuery
      .mockResolvedValueOnce({
        rows: [{
          id: 'idempotent-task-1',
          title: 'idempotent task',
          payload: { current_run_id: null, watchdog_retry_count: 0 },
          started_at: new Date().toISOString(),
          error_message: null,
        }]
      })
      .mockResolvedValue({ rows: [], rowCount: 1 });

    const result1 = await syncOrphanTasksOnStartup();
    expect(result1.requeued).toBe(1);

    // 模拟第二次调用：SELECT WHERE status=in_progress 返回空（任务已被改为 queued）
    vi.clearAllMocks();
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const result2 = await syncOrphanTasksOnStartup();
    expect(result2.requeued).toBe(0);
    expect(result2.orphans_found).toBe(0);
  });

  it.each(['harness_initiative', 'harness_report', 'sprint_report'])(
    '历史开发任务 %s 启动恢复不重派、不改记录', async task_type => {
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'historical-development', task_type,
        title: '历史开发记录', payload: { watchdog_retry_count: 0 },
        started_at: new Date().toISOString(), claimed_by: 'historical-owner' }] });
      mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });
      const { syncOrphanTasksOnStartup } = await import('../executor.js');
      const result = await syncOrphanTasksOnStartup();
      expect(result.requeued).toBe(0);
      expect(result.orphans_found).toBe(0);
      expect(mockQuery.mock.calls).toHaveLength(1);
    },
  );
});

it('Brain 重启保留远端受管编码的认领和 run', async () => {
  vi.clearAllMocks();
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [], rowCount: 1 }).mockResolvedValueOnce({ rows: [{
    id: '15931ded-fb89-4954-a841-699503755420', title: 'Workspace 受管开发',
    task_type: 'codex_dev', executor_kind: 'external-worker', claimed_by: 'brain-tick-7',
    payload: { current_run_id: '77446e2a-d944-44aa-9701-c20909817b0f' },
    started_at: new Date(Date.now() - 600_000).toISOString(), error_message: null,
  }] });

  const { syncOrphanTasksOnStartup } = await import('../executor.js');
  expect(await syncOrphanTasksOnStartup()).toMatchObject({ external_skipped: 1, orphans_found: 0, requeued: 0 });
  expect(mockQuery.mock.calls).toHaveLength(1);
});

it('Linux audit专管kind启动同步保持父任务及证据的原claim',async()=>{
 vi.clearAllMocks();mockQuery.mockResolvedValue({rows:[],rowCount:1}).mockResolvedValueOnce({rows:[
  {id:'linux-parent',task_type:'audit',executor_kind:'linux-pool-controller',claimed_by:'linux-pool-onboarding',payload:{},started_at:new Date(Date.now()-600000).toISOString()},
  {id:'linux-evidence',task_type:'audit',executor_kind:'linux-pool-controller',claimed_by:'linux-script-canary:fixture',payload:{},started_at:new Date(Date.now()-600000).toISOString()}
 ]});
 const {syncOrphanTasksOnStartup}=await import('../executor.js');const result=await syncOrphanTasksOnStartup();
 expect(result.requeued).toBe(0);expect(result.orphans_fixed).toBe(0);expect(result.external_skipped).toBe(2);
 expect(mockQuery.mock.calls.some(([sql])=>/UPDATE tasks/.test(sql))).toBe(false);
});

it('退役自主coding的历史data任务不进入现役外部恢复，也不重派或清claim', async () => {
  vi.clearAllMocks();
  mockQuery.mockResolvedValue({ rows: [], rowCount: 1 }).mockResolvedValueOnce({ rows: [
    { id: 'cw-task', task_type: 'data', executor_kind: 'coding-workflow-runner', claimed_by: 'coding-workflow-runner@mmv', payload: { coding_workflow: true, headed_manual: 'true' }, started_at: new Date(Date.now() - 600000).toISOString() },
  ] });
  const { syncOrphanTasksOnStartup } = await import('../executor.js');
  const result = await syncOrphanTasksOnStartup();
  expect(result.requeued).toBe(0);
  expect(result.orphans_fixed).toBe(0);
  expect(result.external_skipped).toBe(0);
  expect(result.orphans_found).toBe(0);
  expect(mockQuery.mock.calls).toHaveLength(1);
  expect(mockQuery.mock.calls.some(([sql]) => /UPDATE tasks/.test(sql))).toBe(false);
});

// 生产353作者任务形状：有真实外部认领，但Brain本机没有run进程。
describe('startup保留已认领的外部有头执行权', () => {
  it('headed-session带持久化owner且无runId时不得作为inline孤儿回队', async () => {
    vi.clearAllMocks();
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({rows:[{
      id:'bb9e7996-caab-4db7-8651-6a0ef251bf9f', title:'固定来源注册',
      task_type:'research', executor_kind:'headed-session',
      claimed_by:'ci:authoring-main-source', payload:{workflow_authoring:true},
      started_at:new Date().toISOString(), error_message:null,
    }]});
    mockQuery.mockResolvedValue({rows:[],rowCount:1});
    const {syncOrphanTasksOnStartup}=await import('../executor.js');
    const result=await syncOrphanTasksOnStartup();
    expect(result.requeued).toBe(0);
    expect(mockQuery.mock.calls.filter(([sql])=>/UPDATE\s+tasks/i.test(sql))).toHaveLength(0);
  });
});

describe('startup恢复遵守部署角色', () => {
  it('canary=1在访问共享数据库之前返回零计数', async () => {
    vi.stubEnv('BRAIN_DEPLOY_CANARY', '1');
    mockQuery.mockReset();
    try {
      const { syncOrphanTasksOnStartup } = await import('../executor.js');
      expect(await syncOrphanTasksOnStartup()).toEqual({
        orphans_found: 0, orphans_fixed: 0, requeued: 0,
        rebuilt: 0, external_skipped: 0,
      });
      expect(mockQuery).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('primary canary=0仍恢复本地无runId孤儿', async () => {
    vi.stubEnv('BRAIN_DEPLOY_CANARY', '0');
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({ rows: [{
      id: 'primary-local-orphan', title: '本地孤儿',
      executor_kind: 'brain-local', claimed_by: 'brain:primary',
      payload: {}, started_at: new Date().toISOString(), error_message: null,
    }] });
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });
    try {
      const { syncOrphanTasksOnStartup } = await import('../executor.js');
      const result = await syncOrphanTasksOnStartup();
      expect(result.requeued).toBe(1);
      expect(mockQuery.mock.calls.some(([sql]) => /UPDATE\s+tasks/i.test(sql)
        && /status = 'queued'/.test(sql))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});


it('外部领单式工作单不会回落/dev或由手动派发伪造本机run', async () => {
  mockQuery.mockClear();
  const safety = await import('../runtime-safety.js');
  const boundary = vi.spyOn(safety, 'assertExternalExecutionAllowed').mockImplementation(() => {});
  const { getSkillForTaskType, triggerCeceliaRun } = await import('../executor.js');
  const task = { id: 'external-passport', task_type: 'content-pipeline', payload: { executor: 'codex', machine: 'xian' } };
  try {
    expect(getSkillForTaskType(task.task_type, task.payload)).toBeNull();
    const result = await triggerCeceliaRun(task);
    expect(result).toMatchObject({ success: false, reason: 'external_consumer_required' });
    expect(result.runId).toBeUndefined();
    expect(mockQuery).not.toHaveBeenCalled();
  } finally { boundary.mockRestore(); }
});
