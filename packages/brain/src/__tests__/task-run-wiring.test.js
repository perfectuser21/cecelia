import { runDeps } from './helpers/task-run-effects.js';
/**
 * [BEHAVIOR] run 原语接线（链 bf5088a3 棒1，任务 66db3dfb）：
 *  - recordRunFromCallback / startRunForExecResult 的分支语义（内存 pool 替身，只验 SQL 走向）
 *  - fail-open：DB 抛错绝不外泄
 *  - 五条执行路径的接线钉子（executor 漏斗 / dispatcher / openclaw-agent / 回执通道 / kernel 终态）
 *  - cecelia-run.sh 终态回执携带 run_id + exit_code（脚本侧不改码的前提，钉死这一耦合）
 * 真 PG 落库语义见 integration/task-run-primitive.pg.integration.test.js。
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  startRun,
  finishRun,
  recordRunFromCallback,
  startRunForExecResult,
} from '../lib/task-run.js';

const BRAIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => readFileSync(path.join(BRAIN_ROOT, rel), 'utf8');

/** 记录每条 SQL 的内存 pool；INSERT 视为新建（返回一行），可配置为已存在。 */
function fakePool({ insertRows = [{ id: 'row-1', run_id: 'r' }], existing = [{ id: 'row-0' }], failWith } = {}) {
  const calls = [];
  let taskId = 'owned-task';
  return {
    calls,
    emit: vi.fn(async () => {}),
    query: vi.fn(async (sql, params) => {
      calls.push({ sql: String(sql), params });
      if (failWith) throw failWith;
      if (/INSERT INTO task_runs/i.test(sql)) { taskId = params[0]; return { rows: insertRows }; }
      if (/UPDATE task_runs/i.test(sql)) return { rows: [{ id: 'row-1', task_id: taskId, status: params[1], result: JSON.parse(params[2]) }] };
      return { rows: existing };
    }),
  };
}
const kinds = (pool) => pool.calls.map((c) => (/INSERT/i.test(c.sql) ? 'insert' : /UPDATE/i.test(c.sql) ? 'update' : 'select'));

describe('recordRunFromCallback — 回执通道 → run 原语', () => {
  it('无 run_id 的回执无从关联，直接跳过（不碰库）', async () => {
    const pool = fakePool();
    const out = await recordRunFromCallback({ taskId: 't1', status: 'completed' }, runDeps(pool));
    expect(out.skipped).toBe(true);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('running 回执只补行（幂等 upsert），不结束', async () => {
    const pool = fakePool();
    await recordRunFromCallback({ taskId: 't1', runId: 'r1', status: 'running' }, runDeps(pool));
    expect(kinds(pool)).toEqual(['insert']);
    expect(pool.calls[0].params[2]).toContain('"source":"execution-callback"');
  });

  it('终态回执：补行 + finishRun，exit code 与产物（result.artifacts + pr_url）入 result', async () => {
    const pool = fakePool();
    await recordRunFromCallback(
      { taskId: 't1', runId: 'r1', status: 'completed', exitCode: 0, result: { artifacts: ['pr:1'] }, prUrl: 'https://github.com/o/r/pull/9' },
      runDeps(pool),
    );
    expect(kinds(pool)).toEqual(['insert', 'update']);
    const upd = pool.calls[1];
    expect(upd.params[1]).toBe('success');
    expect(JSON.parse(upd.params[2])).toEqual({ exit_code: 0, artifacts: ['pr:1', 'https://github.com/o/r/pull/9'] });
    expect(upd.params[3]).toBeNull();
    expect(pool.emit).toHaveBeenCalledTimes(1);
    expect(pool.emit).toHaveBeenCalledWith('run.finished', 'task-run', {
      runId: 'r1', taskId: 't1', status: 'success',
      result: { exit_code: 0, artifacts: ['pr:1', 'https://github.com/o/r/pull/9'] },
    });
  });

  it("cecelia-run 的 'AI Done' / 'AI Failed' 别名各自归到 success / failed，失败带 error", async () => {
    const done = fakePool();
    await recordRunFromCallback({ taskId: 't', runId: 'r', status: 'AI Done', exitCode: 0 }, runDeps(done));
    expect(done.calls[1].params[1]).toBe('success');
    const failed = fakePool();
    await recordRunFromCallback({ taskId: 't', runId: 'r', status: 'AI Failed', exitCode: 2, error: 'boom' }, runDeps(failed));
    expect(failed.calls[1].params[1]).toBe('failed');
    expect(failed.calls[1].params[3]).toBe('boom');
  });

  it('未知/中间态回执（in_progress 等）只保证行存在，不伪造终态', async () => {
    const pool = fakePool();
    await recordRunFromCallback({ taskId: 't', runId: 'r', status: 'in_progress' }, runDeps(pool));
    expect(kinds(pool)).toEqual(['insert']);
  });
});

/**
 * [BEHAVIOR] stage 回执 = 一次已结束的 stage run（棒1-brain-2，任务 8e5521ae）。
 * 09-27 06:00 生产批实证：执行机每个 stage 结束 POST {status:'in_progress', run_id:'<run>__aN.<stage>',
 * result:{stage, stage_status, metrics, evidence, probes}}，只有 finalize 才发终态。
 * 旧行为：非终态只 startRun → 四行 status=running、result 空、永不结束、run.finished 从不 emit。
 * 语义修正：回执 status 非终态 且 result.stage 为字符串 ⇒ 该 stage run 已结束、任务继续。
 */
describe('recordRunFromCallback — stage 回执（in_progress + result.stage）作为已结束的 stage run', () => {
  const stageReceipt = (stage_status, extra = {}) => ({
    stage: 'delivery',
    stage_status,
    metrics: { sent: 3, replied: 1 },
    evidence: ['s3://bucket/delivery.log'],
    probes: [{ key: 'delivery.sent', observed: 3, probed_at: '2026-09-27T06:00:00Z' }],
    ...extra,
  });
  const runId = 'social-keyword-leadgen-crontab-auto09270600__a1.delivery';

  it('stage_status=completed → startRun 后立即 finishRun(success)，result 带 stage/stage_status/metrics/evidence/probes，run.finished 恰好一次', async () => {
    const pool = fakePool();
    const emit = vi.fn().mockResolvedValue(undefined);
    const out = await recordRunFromCallback(
      { taskId: 't1', runId, status: 'in_progress', result: stageReceipt('completed') },
      { pool, emit },
    );
    expect(kinds(pool)).toEqual(['insert', 'update']);
    const upd = pool.calls[1];
    expect(upd.sql).toMatch(/ended_at = NOW\(\)/);
    expect(upd.params[1]).toBe('success');
    expect(JSON.parse(upd.params[2])).toMatchObject({
      stage: 'delivery',
      stage_status: 'completed',
      metrics: { sent: 3, replied: 1 },
      evidence: ['s3://bucket/delivery.log'],
      probes: [{ key: 'delivery.sent', observed: '3', probed_at: '2026-09-27T06:00:00Z' }],
    });
    expect(JSON.parse(upd.params[2]).blocked).toBeUndefined();
    expect(out.finished).toEqual({ updated: true });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toBe('run.finished');
    // 任务本身不置终态：本函数只写 task_runs，绝不碰 tasks 表
    expect(pool.calls.every((c) => /task_runs/i.test(c.sql) && !/UPDATE tasks\b/i.test(c.sql))).toBe(true);
  });

  it('stage_status=failed → finishRun(failed)，error 带上', async () => {
    const pool = fakePool();
    const emit = vi.fn();
    await recordRunFromCallback(
      { taskId: 't1', runId, status: 'in_progress', result: stageReceipt('failed'), error: 'ssh hop timeout' },
      { pool, emit },
    );
    expect(kinds(pool)).toEqual(['insert', 'update']);
    expect(pool.calls[1].params[1]).toBe('failed');
    expect(pool.calls[1].params[3]).toBe('ssh hop timeout');
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('stage_status=blocked → 正常退让非故障：finishRun(success) 且 result.blocked=true，不算 failed', async () => {
    const pool = fakePool();
    const emit = vi.fn();
    await recordRunFromCallback(
      { taskId: 't1', runId, status: 'in_progress', result: stageReceipt('blocked') },
      { pool, emit },
    );
    expect(kinds(pool)).toEqual(['insert', 'update']);
    expect(pool.calls[1].params[1]).toBe('success');
    const res = JSON.parse(pool.calls[1].params[2]);
    expect(res.blocked).toBe(true);
    expect(res.stage_status).toBe('blocked');
    expect(pool.calls[1].params[3]).toBeNull();
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('有 stage 但 stage_status 缺失/未知 → 不猜终态：只补行不结束、不 emit', async () => {
    const pool = fakePool();
    const emit = vi.fn();
    await recordRunFromCallback(
      { taskId: 't1', runId, status: 'in_progress', result: { stage: 'delivery', metrics: {} } },
      { pool, emit },
    );
    expect(kinds(pool)).toEqual(['insert']);
    await recordRunFromCallback(
      { taskId: 't1', runId, status: 'in_progress', result: { stage: 'delivery', stage_status: 'weird' } },
      { pool, emit },
    );
    expect(kinds(pool)).toEqual(['insert', 'insert']);
    expect(emit).not.toHaveBeenCalled();
  });

  it('无 result.stage 的 in_progress 回执保持原行为：只补行、不结束、不 emit', async () => {
    const pool = fakePool();
    const emit = vi.fn();
    await recordRunFromCallback(
      { taskId: 't1', runId: 'plain-run', status: 'in_progress', result: { note: 'heartbeat' } },
      { pool, emit },
    );
    expect(kinds(pool)).toEqual(['insert']);
    expect(emit).not.toHaveBeenCalled();
  });

  it('finalize 终态回执（cleanup 段）走原终态路径：status=completed 与 stage 并存时按 status 定终态', async () => {
    const pool = fakePool();
    const emit = vi.fn();
    await recordRunFromCallback(
      {
        taskId: 't1',
        runId: 'social-keyword-leadgen-crontab-auto09270600__cleanup',
        status: 'completed',
        exitCode: 0,
        result: stageReceipt('completed', { stage: 'cleanup' }),
      },
      { pool, emit },
    );
    expect(kinds(pool)).toEqual(['insert', 'update']);
    expect(pool.calls[1].params[1]).toBe('success');
    expect(JSON.parse(pool.calls[1].params[2])).toMatchObject({ exit_code: 0, stage: 'cleanup' });
    expect(emit).toHaveBeenCalledTimes(1);
  });
});

describe('startRunForExecResult — 触发返回值 → run 行', () => {
  const task = { id: 'task-1', task_type: 'dev' };

  it('触发失败（success !== true）不留 run', async () => {
    const pool = fakePool();
    const id = await startRunForExecResult({ task, execResult: { success: false }, source: 'executor' }, runDeps(pool));
    expect(id).toBeNull();
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('有 runId：startRun 幂等，返回同一 runId，context 带 source/task_type/executor', async () => {
    const pool = fakePool();
    const id = await startRunForExecResult(
      { task, execResult: { success: true, runId: 'run-9', executor: 'codex-bridge' }, source: 'executor' },
      runDeps(pool),
    );
    expect(id).toBe('run-9');
    const ctx = JSON.parse(pool.calls[0].params[2]);
    expect(ctx).toMatchObject({ source: 'executor', task_type: 'dev', executor: 'codex-bridge' });
  });

  it('internal handler（无 runId）：合成 runId 落行并立即 finish 成功，避免长期误报裸跑', async () => {
    const pool = fakePool();
    const id = await startRunForExecResult(
      { task, execResult: { success: true, internal: true, action: 'diagnose' }, source: 'executor' },
      runDeps(pool),
    );
    expect(id).toMatch(/^internal-task-1-/);
    expect(kinds(pool)).toEqual(['insert', 'update']);
    expect(JSON.parse(pool.calls[0].params[2]).synthetic).toBe(true);
    expect(pool.calls[1].params[1]).toBe('success');
  });

  it('异常形状（success 却无 runId 且非 internal）：合成 runId 只落 running，不猜终态', async () => {
    const pool = fakePool();
    const id = await startRunForExecResult({ task, execResult: { success: true }, source: 'dispatcher' }, runDeps(pool));
    expect(id).toMatch(/^dispatch-task-1-/);
    expect(kinds(pool)).toEqual(['insert']);
  });

  it('dispatcher 兜底与 executor 漏斗对同一 runId 幂等：已存在行不重复 finish', async () => {
    const pool = fakePool({ insertRows: [] });
    await startRunForExecResult({ task, execResult: { success: true, runId: 'run-9' }, source: 'dispatcher' }, runDeps(pool));
    expect(kinds(pool)).toEqual(['insert', 'select']);
  });
});

describe('fail-open — 留痕失败绝不拖垮执行主链', () => {
  const boom = new Error('db down');
  it('startRun / finishRun / recordRunFromCallback / startRunForExecResult 遇 DB 错误都不抛', async () => {
    const pool = fakePool({ failWith: boom });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(startRun({ taskId: 't', runId: 'r', source: 'x' }, runDeps(pool))).resolves.toBeNull();
    await expect(finishRun({ runId: 'r', status: 'completed' }, runDeps(pool))).resolves.toEqual({ updated: false });
    await expect(recordRunFromCallback({ taskId: 't', runId: 'r', status: 'completed' }, runDeps(pool))).resolves.toBeDefined();
    await expect(
      startRunForExecResult({ task: { id: 't' }, execResult: { success: true, runId: 'r' }, source: 'x' }, runDeps(pool)),
    ).resolves.toBe('r');
    warn.mockRestore();
  });

  it('缺 source / 缺 taskId 也只 warn 返回 null（留痕缺参不炸执行）', async () => {
    const pool = fakePool();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(startRun({ taskId: 't', runId: 'r' }, runDeps(pool))).resolves.toBeNull();
    await expect(startRun({ runId: 'r', source: 'x' }, runDeps(pool))).resolves.toBeNull();
    expect(pool.query).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('finishRun 对 running / 未知状态不动库（只认真实终态，不伪造）', async () => {
    const pool = fakePool();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(finishRun({ runId: 'r', status: 'running' }, runDeps(pool))).resolves.toEqual({ updated: false });
    await expect(finishRun({ runId: 'r', status: 'weird' }, runDeps(pool))).resolves.toEqual({ updated: false });
    expect(pool.query).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('执行路径接线钉子（漏接即红）', () => {
  it('executor：真实准入外层调用隔离内层，执行结果仍经 startRunForExecResult 漏斗', () => {
    const src = read('src/executor.js');
    expect(src).toMatch(/from '\.\/lib\/task-run\.js'/);
    const wrapper = src.match(/^async function triggerCeceliaRun\(task, options = \{\}\) \{[\s\S]*?^\}/m)?.[0];
    const admitted = src.match(/^async function triggerAdmittedCeceliaRun\(task, toonflowClaim, selectedInvestigation\) \{[\s\S]*?^\}/m)?.[0];
    expect(wrapper).toBeDefined();
    expect(admitted).toBeDefined();
    // 范围限定为各自真实函数体，不允许跨到其它函数找到同名调用蒙过。
    expect(wrapper).toContain('const borrowed = ownsBrainLaunch(options.drainAdmission, task?.id);');
    expect(wrapper).toContain('const admission = borrowed ? options.drainAdmission : beginBrainLaunch(task?.id);');
    expect(wrapper).toMatch(/if \(!admission\) return \{ success: false, reason: 'draining'/);
    expect(wrapper).toMatch(/try \{\s*return await triggerAdmittedCeceliaRun\(task, options\.toonflowDispatchClaim, options\.selectedInvestigation\);\s*\} finally \{\s*if \(!borrowed\) finishBrainLaunch\(admission\);\s*\}/);
    expect(admitted).toMatch(/^async function triggerAdmittedCeceliaRun\(task, toonflowClaim, selectedInvestigation\)\s*\{\s*assertExternalExecutionAllowed\(\);/);
    expect(admitted).toMatch(/if \(isRetiredDecomposition\(task\)\)\s*\{\s*return \{ success: false,/);
    const execution = 'const execResult = await _triggerCeceliaRunInner(task, toonflowClaim);';
    const run = 'const runId = await startRunForExecResult({ task, execResult, source });';
    expect(admitted).toContain(execution);
    expect(admitted).toContain(run);
    expect(admitted.indexOf(execution)).toBeGreaterThan(admitted.indexOf('if (isRetiredDecomposition(task))'));
    expect(admitted.indexOf(run)).toBeGreaterThan(admitted.indexOf(execution));
    expect(src).toMatch(/^async function _triggerCeceliaRunInner\(task, toonflowClaim\) \{\s*if \(task\.task_type === 'codex_dev'\) return triggerManagedCodingWorker\(task, toonflowClaim\);/m);
  });

  it('dispatcher：兜底 startRunForExecResult，且 dispatched 事件带 task_id（裸跑检测 join 键）', () => {
    const src = read('src/dispatcher.js');
    expect(src).toMatch(/startRunForExecResult\(\{ task: nextTask, execResult, source: 'dispatcher' \}\)/);
    expect(src).toMatch(/recordDispatchResult\(pool, true, null, undefined, nextTask\.id\)/);
    expect(src).not.toMatch(/recordDispatchResult\(pool, true\)/);
  });

  it('历史openclaw-agent收割终态仍经finishRun记账', () => {
    const src = read('src/openclaw-agent-executor.js');
    expect(src).toMatch(/await finishRun\(/);
  });

  it('execution-callback：回执经 recordRunFromCallback 留痕（在 callback_queue 落库之后、幂等短路之前）', () => {
    const src = read('src/routes/execution.js');
    const at = src.indexOf('await recordRunFromCallback(');
    expect(at).toBeGreaterThan(src.indexOf("router.post('/execution-callback'"));
    expect(at).toBeGreaterThan(src.indexOf('callback_queue unavailable'));
    expect(at).toBeLessThan(src.indexOf('幂等性保护：run_id + status 组合去重'));
  });

  it('cecelia-run.sh 终态回执带 run_id + exit_code（脚本不改码，由 execution-callback 收尾）', () => {
    const sh = read('scripts/cecelia-run.sh');
    expect(sh).toMatch(/--arg run_id "\$CHECKPOINT_ID"/);
    expect(sh).toMatch(/run_id: \$run_id/);
    expect(sh).toMatch(/exit_code: \$exit_code_val/);
    expect(sh).toMatch(/execution-callback/);
    // 原「cecelia-bridge.cjs 透传 checkpoint_id / execution-callback」断言随 Claude 通道退役改写（任务 76a160b3）：
    // bridge 不再拉起 cecelia-run，/trigger-cecelia 一律 410；cecelia-run.sh 开头即以 claude_channel_retired 退出。
    const bridge = read('scripts/cecelia-bridge.cjs');
    expect(bridge).not.toMatch(/execution-callback/);
    expect(bridge).not.toMatch(/checkpoint_id/);
    expect(bridge).toContain('claude_channel_retired');
    expect(sh).toContain('claude_channel_retired');
  });
});
