// 旧路由/payload合同使用注入执行动作；目录真实DB权限由execution-directory.pg覆盖。
vi.mock('../execution-directory/legacy-executor.js',async original=>({...await original(),withLegacyExecution:async(_input,operation)=>operation()}));
vi.mock('../execution-directory/store.js', async original => ({
  ...await original(), authorize: (...args) => authorizeCodingFixture(...args),
}));
// 此执行器测试注入模拟传输；真实隔离入口由 runtime-isolation.test.js 验证。
vi.mock('../runtime-safety.js', () => ({ assertExternalExecutionAllowed: () => {} }));
/**
 * executor-route-override.test.js — phase 2 单元 1
 *
 * 验证 triggerCeceliaRun 顶部的显式 override 分支（REVIEW 短路之后、location 路由之前）：
 *   - payload.executor=codex + machine=xian-m4 → triggerCodexBridge(task, route.url)
 *     （断言：fetch 被调到 route.url/run；走 codex-bridge，不进 US claude 路径）
 *   - payload.executor=claude → 不调 codex bridge，落 US Claude 收口——已退役（任务 76a160b3）
 *     （断言：fetch 没被调到 codex /run；返回 reason=claude_channel_retired，不 spawn、不 trace）
 *   - resolveExecutor 抛错 → 任务标 failed + 不派发
 *     （断言：updateTaskStatus(task.id,'failed',...) 被调；fetch / traceStep 都没被调）
 *   - 无 payload.machine/executor → 现有 location 路由完全不变（回归保护）
 *     （location='xian' → triggerCodexBridge(task)；默认 → US claude 收口 = claude_channel_retired）
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { authorizeCodingFixture, codingFixtureToken, codingWorkerAccepted, seedExecutionDirectoryFixture } from './helpers/execution-directory-fixture.js';

const managedDb = vi.hoisted(() => ({ task: null, failOwnerWrite: false, events: [] }));

// ── 注入 resolveExecutor（单元 1 的核心依赖，可控返回 / 抛错）─────────
const resolveExecutorMock = vi.fn();
const ExecutorRouteErrorMock = class ExecutorRouteError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ExecutorRouteError';
  }
};
vi.mock('../routing/resolve-executor.js', () => ({
  resolveExecutor: (...args) => resolveExecutorMock(...args),
  ExecutorRouteError: ExecutorRouteErrorMock,
  FALLBACK_ROUTE: { machineId: 'mac-mini-m4-us', executor: 'claude', url: 'http://localhost:3457' },
}));

// ── 任务状态写回（断言 failed loud-fail 用）────────────────────────
const updateTaskStatusMock = vi.fn(async () => {});
vi.mock('../task-updater.js', () => ({
  updateTaskStatus: (...args) => updateTaskStatusMock(...args),
  updateTaskProgress: vi.fn(),
}));

// ── task-router：默认 location='us'，可被单测覆写 ──────────────────
const getTaskLocationMock = vi.fn(() => 'us');
// Slice5: internal task handler 路由（默认 null=非 internal，不影响现有路径）
vi.mock('../task-router.js', () => ({
  getTaskLocation: (...args) => getTaskLocationMock(...args),
  TASK_REQUIREMENTS: {},
}));

// ── task-type-config-cache：默认无动态配置（走 hardcoded LOCATION_MAP）─
vi.mock('../task-type-config-cache.js', () => ({
  loadCache: vi.fn(),
  refreshCache: vi.fn(),
  getCachedLocation: vi.fn(() => null),
  getCachedConfig: vi.fn(() => null),
}));

// ── trace：US claude 路径入口标记（traceStep 被调 = 进了 US claude）──
const traceStartMock = vi.fn(async () => {});
const traceEndMock = vi.fn(async () => {});
const traceStepMock = vi.fn(() => ({ start: traceStartMock, end: traceEndMock }));
vi.mock('../trace.js', () => ({
  traceStep: (...args) => traceStepMock(...args),
  LAYER: { L0_ORCHESTRATOR: 'l0' },
  STATUS: { FAILED: 'failed', SUCCESS: 'success' },
  EXECUTOR_HOSTS: { US_VPS: 'us', HK: 'hk' },
}));

// ── codex bridge 旁路依赖（让 triggerCodexBridge 能直达 fetch）──────
vi.mock('../decisions-context.js', () => ({ getDecisionsSummary: vi.fn(async () => '') }));
vi.mock('../db.js', () => ({ default: { query: vi.fn(async (sql, params) => {
  if (sql.includes("executor_kind = 'external-worker'")) {
    if (managedDb.failOwnerWrite) throw new Error('owner write rejected');
    managedDb.task = { ...managedDb.task, id: params[0], executor_kind: 'external-worker',
      payload: { ...managedDb.task?.payload, current_run_id: params[1], run_status: 'triggered' } };
    managedDb.events.push('owner-persisted');
  }
  return { rows: [], rowCount: 1 };
}) } }));

// 其余 executor.js 顶层副作用依赖最小化 mock
vi.mock('child_process', () => ({
  spawn: vi.fn(() => ({ on: vi.fn(), unref: vi.fn(), pid: 12345, stdout: { on: vi.fn() }, stderr: { on: vi.fn() } })),
  execSync: vi.fn(() => ''),
  exec: vi.fn(),
}));
vi.mock('fs/promises', () => ({ writeFile: vi.fn(), mkdir: vi.fn(), access: vi.fn() }));

describe('triggerCeceliaRun: 显式 executor override 分支（phase 2 单元 1）', () => {
  let triggerCeceliaRun;
  let fetchMock;

  beforeEach(async () => {
    vi.clearAllMocks();
    managedDb.task = null; managedDb.failOwnerWrite = false; managedDb.events = [];
    await seedExecutionDirectoryFixture();
    vi.stubEnv('KERNEL_FLEET_BRIDGE_TOKEN', codingFixtureToken);
    getTaskLocationMock.mockReturnValue('us');

    // fetch：codex bridge /run 命中此 mock；US claude 不走 fetch
    fetchMock = vi.fn(async (url, options) => {
      if (String(url).endsWith('/coding/runs/start')) {
        managedDb.events.push('worker-called');
        return codingWorkerAccepted(options.body);
      }
      return { ok: true, json: async () => ({ok:true,status:'healthy',accounts:[{primaryUsedPct:10,tokenExpired:false}],account:'team3'}) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const executor = await import('../executor.js');
    triggerCeceliaRun = executor.triggerCeceliaRun;
  });

  it('旧Commander核验标签缺原生绑定时明确停放，零Bridge请求',async()=>{
    getTaskLocationMock.mockReturnValue('xian');
    const task={id:'cccccccc-cccc-4ddd-aeee-fffffffffffe',task_type:'research',title:'独立核验',payload:{verification_transport:'openclaw-agent-v1',run_id:'wfv-independent'}};
    expect(await triggerCeceliaRun(task)).toMatchObject({success:false,reason:'native_agent_verification_binding_required'});
    expect(resolveExecutorMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 原「普通Docker本地启动不能借MMV bridge grant（execution_legacy_identity_required）」测的 HARNESS_DOCKER_ENABLED
  // 起 claude 容器分支已随 Claude 通道退役删除（任务 76a160b3）；改为断言开着该 env 也不起容器。
  it('HARNESS_DOCKER_ENABLED=true 也不起 claude 容器，返回 claude_channel_retired',async()=>{
    vi.stubEnv('HARNESS_DOCKER_ENABLED','true');vi.stubEnv('CECELIA_MACHINE_ID','us-mac-m4');
    try {
      const result=await triggerCeceliaRun({id:'cccccccc-cccc-4ddd-aeee-ffffffffffff',task_type:'dev',title:'local authority',payload:{repo:'perfectuser21/cecelia'}});
      expect(result).toMatchObject({success:false,reason:'claude_channel_retired',error:'claude_channel_retired'});
      expect(fetchMock.mock.calls.some(([url])=>String(url).includes('/trigger-cecelia'))).toBe(false);
    }finally{vi.unstubAllEnvs();}
  });

  // US claude 收口已退役：不 trace、不 fetch /trigger-cecelia，返回 claude_channel_retired
  function expectClaudeRetired(res) {
    expect(res).toMatchObject({ success: false, reason: 'claude_channel_retired' });
    expect(traceStepMock).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/trigger-cecelia'))).toBe(false);
  }

  // 找出所有打到「/run」（codex bridge 入口）的 fetch 调用
  function codexFetchCalls() {
    return fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/run'));
  }

  it('research 的显式 Codex override（machine=xian-m4）→ triggerCodexBridge(task, route.url)', async () => {
    resolveExecutorMock.mockResolvedValue({
      machineId: 'xian-m4',
      executor: 'codex',
      url: 'http://100.86.57.69:13458',
    });
    const task = {
      id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      task_type: 'research',
      title: 't',
      payload: { machine: 'xian-m4', executor: 'codex' },
    };

    const res = await triggerCeceliaRun(task);

    // resolveExecutor 被这条 task 调用
    expect(resolveExecutorMock).toHaveBeenCalledWith(task);
    // 走了 codex-bridge（不是 US claude）
    expect(res.executor).toBe('codex-bridge');
    // fetch 打到 route.url（而非默认 xian bridge），即 triggerCodexBridge(task, route.url)
    const calls = codexFetchCalls();
    expect(calls.length).toBe(1);
    expect(String(calls[0][0])).toBe('http://100.86.57.69:13458/run');
    // 没进 US claude 路径
    expect(traceStepMock).not.toHaveBeenCalled();
  });

  it.each([
    ['dev', { headed_manual: 'true' }],
    ['codex_dev', { work_kind: 'coding_review' }],
    ['codex_qa', {}],
    ['codex_test_gen', {}],
    ['research', { work_kind: 'coding_mutation' }],
    ['research', { work_kind: 'coding_review' }],
  ])('%s 不能借显式路由把编码送往旧桥 %j', async (task_type, extra) => {
    resolveExecutorMock.mockResolvedValue({ machineId: 'xian-m4', executor: 'codex', url: 'http://100.86.57.69:13458' });
    const payload = { machine: 'xian-m4', executor: 'codex', ...extra };
    const result = await triggerCeceliaRun({ id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeef', task_type, title: '编码', payload });
    expect(codexFetchCalls()).toHaveLength(0);
    expect(result.success).toBe(false);
    const { checkCeceliaRunAvailable } = await import('../executor.js');
    expect(await checkCeceliaRunAvailable({ task_type, payload })).toMatchObject({ available: false });
  });

  it('编码任务的显式 override 不能送到手机宿主', async () => {
    resolveExecutorMock.mockResolvedValue({ machineId: 'xian-m4', executor: 'codex', url: 'http://100.86.57.69:13458' });
    const task = { id: 'coding-1', task_type: 'codex_dev', title: '修复回归', payload: { machine: 'xian-m4', executor: 'codex' } };
    const result = await triggerCeceliaRun(task);
    expect(result).toMatchObject({ success: false, error: 'execution_coding_worker_unavailable' });
    expect(resolveExecutorMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('claude override（executor=claude）→ 不调 codex bridge，落 US Claude 收口 → claude_channel_retired', async () => {
    resolveExecutorMock.mockResolvedValue({
      machineId: 'mac-mini-m4-us',
      executor: 'claude',
      url: 'http://localhost:3457',
    });
    const task = {
      id: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff',
      task_type: 'dev',
      title: 't',
      payload: { machine: 'mac-mini-m4-us', executor: 'claude' },
    };

    const res = await triggerCeceliaRun(task);

    expect(resolveExecutorMock).not.toHaveBeenCalled();
    // 没有任何 codex bridge /run 调用
    expect(codexFetchCalls().length).toBe(0);
    // 原断言「进入 US claude 默认路径（traceStep 被调）」→ 已退役：返回 claude_channel_retired
    expectClaudeRetired(res);
    // 不应被标 failed
    expect(updateTaskStatusMock).not.toHaveBeenCalledWith(
      task.id, 'failed', expect.anything(),
    );
  });

  it('resolveExecutor 抛错 → 任务标 failed + 不派发（loud-fail, terminal）', async () => {
    resolveExecutorMock.mockRejectedValue(
      new ExecutorRouteErrorMock("显式路由失败：机器 'xian-m4' 未部署 executor 'claude'"),
    );
    const task = {
      id: 'cccccccc-dddd-eeee-ffff-000000000000',
      task_type: 'research',
      title: 't',
      payload: { machine: 'xian-m4', executor: 'claude' },
    };

    const res = await triggerCeceliaRun(task);

    // 标 failed（loud-fail）
    expect(updateTaskStatusMock).toHaveBeenCalledWith(
      task.id, 'failed', expect.objectContaining({ error_message: expect.stringContaining('executor route') }),
    );
    // 既没派 codex 也没进 US claude
    expect(codexFetchCalls().length).toBe(0);
    expect(traceStepMock).not.toHaveBeenCalled();
    // [BLOCKER 2] terminal：返回 success:true（dispatcher 见 success → 不回退 queued、不污染熔断器），
    // 但带 failed 标记，executor 已把任务标 failed。
    expect(res.success).toBe(true);
    expect(res.failed).toBe(true);
    expect(res.executor).toBe('route-rejected');
    expect(res.taskId).toBe(task.id);
  });

  it('[BLOCKER 1] claude override + getTaskLocation=xian → 短路 location 路由，落 US claude 收口（不被西安劫持）→ claude_channel_retired', async () => {
    // 天然 location='xian' 的 task_type（如 explore），显式 payload.executor='claude'
    // 必须落 US claude，绝不能被下方 if(location==='xian') 二次劫持送到西安 codex。
    resolveExecutorMock.mockResolvedValue({
      machineId: 'mac-mini-m4-us',
      executor: 'claude',
      url: 'http://localhost:3457',
    });
    getTaskLocationMock.mockReturnValue('xian'); // 天然西安，但显式要 claude
    const task = {
      id: 'ffffffff-0000-1111-2222-333333333333',
      task_type: 'codex_dev',
      title: 't',
      payload: { machine: 'mac-mini-m4-us', executor: 'claude' },
    };

    const res = await triggerCeceliaRun(task);

    expect(resolveExecutorMock).not.toHaveBeenCalled();
    // 关键断言：codex bridge 完全没被调（没被西安劫持）
    expect(codexFetchCalls().length).toBe(0);
    // 原断言「落到 US claude 默认派发（traceStep 被调）」→ 已退役：返回 claude_channel_retired
    expectClaudeRetired(res);
    expect(updateTaskStatusMock).not.toHaveBeenCalledWith(
      task.id, 'failed', expect.anything(),
    );
  });

  it.each(['harness_initiative', 'golden_path_proposal', 'harness_report', 'sprint_report'])(
    '已移除的开发类型 %s 在 override 和运行记账前拒绝', async task_type => {
      const task = { id: '11111111-2222-3333-4444-555555555555', task_type,
        title: '旧开发任务', payload: { executor: 'codex', machine: 'xian-m4' } };
      const res = await triggerCeceliaRun(task);
      expect(res).toMatchObject({ success: false, reason: 'task_type_retired', retiredBeforeStart: true });
      expect(resolveExecutorMock).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect((await import('../db.js')).default.query).not.toHaveBeenCalled();
    },
  );

  it('无显式 override 的编码任务只派往授权主工作机', async () => {
    getTaskLocationMock.mockReturnValue('xian');
    const task = {
      id: 'dddddddd-eeee-ffff-0000-111111111111',
      task_type: 'codex_dev',
      title: 't',
      payload: {},
    };

    const res = await triggerCeceliaRun(task);

    // override 分支被跳过
    expect(resolveExecutorMock).not.toHaveBeenCalled();
    // 主工作机在执行前确认授权；手机宿主不参与。
    expect(res.executor).toBe('codex-bridge');
    expect(res.codingLaunch).toMatchObject({
      task_id: task.id, machine_id: 'us-mac-m4', account_id: 'team6', status: 'accepted',
    });
    expect(codexFetchCalls()).toHaveLength(0);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['http://100.71.151.105:5231/coding/runs/start']);
    expect(traceStepMock).not.toHaveBeenCalled();
  });

  it('受管编码派单在调用远端前持久化外部执行归属', async () => {
    const task = { id: 'dddddddd-eeee-ffff-0000-111111111114', task_type: 'codex_dev', payload: {} };

    const result = await triggerCeceliaRun(task);

    expect(result.success).toBe(true);
    expect(managedDb.task).toMatchObject({ id: task.id, executor_kind: 'external-worker',
      payload: { current_run_id: result.runId, run_status: 'triggered' } });
    expect(managedDb.events).toEqual(['owner-persisted', 'worker-called']);
  });

  it('外部执行归属持久化失败时拒绝调用受管 Worker', async () => {
    managedDb.failOwnerWrite = true;
    const task = { id: 'dddddddd-eeee-ffff-0000-111111111115', task_type: 'codex_dev', payload: {} };

    const result = await triggerCeceliaRun(task);

    expect(result).toMatchObject({ success: false, error: 'owner write rejected' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('受管账号没有目标仓库授权时停止，并且不回退到通用账号', async () => {
    const task = {
      id: 'dddddddd-eeee-ffff-0000-111111111113',
      task_type: 'codex_dev',
      payload: { repo: 'perfectuser21/zenithjoy-workspace' },
    };
    const result = await triggerCeceliaRun(task);
    expect(result).toMatchObject({ success: false, error: 'execution_coding_worker_unavailable' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('没有收到可验证的启动回执时保留同次运行待核对', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 202 }));
    const task = { id: 'dddddddd-eeee-ffff-0000-111111111112', task_type:'codex_dev', payload:{} };
    const result = await triggerCeceliaRun(task);
    const request = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(result).toMatchObject({ success:true, dispatchUncertain:true, runId:request.run_id });
    expect(result.codingLaunch).toBeUndefined();
    expect(fetchMock.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(['/coding/runs/start','/coding/runs/inspect']);
    const observed = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(observed.run_id).toBe(request.run_id);
    expect(observed.request_nonce).not.toBe(request.request_nonce);
  });

  it('无 payload → 默认 location=us 落 US Claude 收口 → claude_channel_retired，不调 resolveExecutor（回归保护）', async () => {
    getTaskLocationMock.mockReturnValue('us');
    const task = {
      id: 'eeeeeeee-ffff-0000-1111-222222222222',
      task_type: 'dev',
      title: 't',
      payload: {},
    };

    const res = await triggerCeceliaRun(task);

    expect(resolveExecutorMock).not.toHaveBeenCalled();
    expect(codexFetchCalls().length).toBe(0);
    expectClaudeRetired(res);
  });

});
