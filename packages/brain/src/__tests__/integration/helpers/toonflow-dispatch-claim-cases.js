import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { seedOwnedActiveV2Run } from './controller-authority-fixture.js';

export function registerToonflowDispatchClaimCases({ getPool, actionDatabase, transport, seedQueuedToonflow, storedQueueAnchor }) {
  const NEW = 'b'.repeat(40);

  async function claimQueuedToonflow(task, claimer = 'brain-tick-fixture') {
    const { rows: [claim] } = await getPool().query(`UPDATE tasks SET claimed_by=$2, claimed_at=NOW()
      WHERE id=$1 AND status='queued' AND claimed_by IS NULL RETURNING claimed_at::text AS stamp`, [task.taskId, claimer]);
    return { claimer, claimStamp: claim.stamp, receiptId: task.receiptId, baseSha: task.payload.base_sha };
  }

  it('真实 Action 允许已核对普通 Toonflow 原单的专用调度认领状态转换', async () => {
    const task = await seedQueuedToonflow();
    const claim = await claimQueuedToonflow(task);
    actionDatabase.pool = getPool();
    const { updateTask } = await import('../../../actions.js');
    const request = { task_id: task.taskId, status: 'in_progress' };
    await expect(updateTask(request)).rejects.toMatchObject({ code: 'agent_repo_unsupported' });
    expect(await updateTask(request, { toonflowDispatchClaim: claim })).toMatchObject({
      success: true, task: { id: task.taskId, status: 'in_progress', claimed_by: claim.claimer, payload: task.payload },
    });
    expect(await storedQueueAnchor(task)).toMatchObject({ status: 'in_progress', claimed_by: claim.claimer, receipts: 1 });
  });

  it.each([
    ['其他执行者', claim => ({ ...claim, claimer: 'different-claimer' })],
    ['旧认领时戳', claim => ({ ...claim, claimStamp: '2020-01-01T00:00:00Z' })],
    ['其他收据', claim => ({ ...claim, receiptId: randomUUID() })],
    ['旧基线', claim => ({ ...claim, baseSha: NEW })],
  ])('真实 Action 拒绝%s，保留原排队认领', async (_label, change) => {
    const task = await seedQueuedToonflow();
    const claim = await claimQueuedToonflow(task);
    const before = await storedQueueAnchor(task);
    actionDatabase.pool = getPool();
    const { updateTask } = await import('../../../actions.js');
    const request = { task_id: task.taskId, status: 'in_progress' };
    expect(await updateTask(request, { toonflowDispatchClaim: change(claim) })).toMatchObject({ success: false });
    await expect(updateTask({ ...request, toonflowDispatchClaim: claim })).rejects.toMatchObject({ code: 'agent_repo_unsupported' });
    expect(await storedQueueAnchor(task)).toEqual(before);
  });

  it('真实 Action 在认领锁内要求正式受管路由，不接受错绑分支或已有原生运行权', async () => {
    const wrongRoute = await seedQueuedToonflow({ branch: 'cp-mismatched-receipt' });
    const wrongClaim = await claimQueuedToonflow(wrongRoute);
    const native = await seedQueuedToonflow();
    const nativeClaim = await claimQueuedToonflow(native);
    await getPool().query(`INSERT INTO task_runs(task_id,run_id,status,context)
      VALUES($1,$2,'running','{"source":"native-agent"}')`, [native.taskId, randomUUID()]);
    actionDatabase.pool = getPool();
    const { updateTask } = await import('../../../actions.js');
    await expect(updateTask({ task_id: wrongRoute.taskId, status: 'in_progress' }, { toonflowDispatchClaim: wrongClaim }))
      .rejects.toMatchObject({ code: 'canvas_source_route_mismatch' });
    await expect(updateTask({ task_id: native.taskId, status: 'in_progress' }, { toonflowDispatchClaim: nativeClaim }))
      .rejects.toThrow('native_agent_control_owned');
    for (const [task, claim] of [[wrongRoute, wrongClaim], [native, nativeClaim]]) {
      expect(await storedQueueAnchor(task)).toMatchObject({ status: 'queued', claimed_by: claim.claimer, receipts: 1 });
    }
  });

  async function activateQueuedToonflow() {
    const task = await seedQueuedToonflow();
    const claim = await claimQueuedToonflow(task);
    actionDatabase.pool = getPool();
    transport.calls.length = 0;
    transport.failure = null;
    const { updateTask } = await import('../../../actions.js');
    expect((await updateTask({ task_id: task.taskId, status: 'in_progress' }, { toonflowDispatchClaim: claim })).success).toBe(true);
    const { rows: [started] } = await getPool().query('SELECT * FROM tasks WHERE id=$1', [task.taskId]);
    return { task, started, claim };
  }

  it('真正 Worker POST 前认领已移交时，真实执行漏斗不落 run 且一次请求都不发', async () => {
    const { task, started, claim } = await activateQueuedToonflow();
    const nextRun = randomUUID();
    await getPool().query(`UPDATE tasks SET claimed_by='new-owner',claimed_at=NOW(),executor_kind='external-worker',
      payload=payload || jsonb_build_object('current_run_id',$2::text) WHERE id=$1`, [task.taskId,nextRun]);
    const { triggerCeceliaRun } = await import('../../../executor.js');
    const result = await triggerCeceliaRun(started, { toonflowDispatchClaim: claim });
    expect(result).toMatchObject({ success: false, reason: 'toonflow_dispatch_claim_unconfirmed' });
    expect(transport.calls).toEqual([]);
    const { rows: [actual] } = await getPool().query('SELECT * FROM tasks WHERE id=$1', [task.taskId]);
    expect(actual).toMatchObject({ status: 'in_progress', claimed_by: 'new-owner', executor_kind: 'external-worker',
      payload: { ...task.payload, current_run_id: nextRun } });
  });

  it.each(['authority', 'worker_draining', 'coding_worker_unavailable'])('已证实未启动 %s，只回收同证据的认领和预留', async reason => {
    const { task, started, claim } = await activateQueuedToonflow();
    transport.failure = { when: reason === 'authority' ? 'authority' : 'transport',
      error: Object.assign(Error(reason), { workerRejectedBeforeSpawn: reason !== 'authority' }) };
    const { triggerCeceliaRun } = await import('../../../executor.js');
    const { restoreUnstartedToonflowTask } = await import('../../../lib/toonflow-dispatch-claim.js');
    const outcome = await triggerCeceliaRun(started, { toonflowDispatchClaim: claim });
    expect(outcome).toMatchObject({ success: false, reason });
    expect(transport.calls).toHaveLength(reason === 'authority' ? 0 : 1);
    if (reason === 'authority') expect(outcome.beforeWorker).toBe(true);
    else {
      expect(outcome.rejectedRunId).toBe(transport.calls[0].runId);
      expect(await restoreUnstartedToonflowTask(getPool(), started, claim, randomUUID())).toBe(false);
    }
    expect(await restoreUnstartedToonflowTask(getPool(), started, claim, outcome.rejectedRunId)).toBe(true);
    const { rows: [actual] } = await getPool().query('SELECT * FROM tasks WHERE id=$1', [task.taskId]);
    expect(actual).toMatchObject({ status: 'queued', claimed_by: null, claimed_at: null, started_at: null,
      executor_kind: null, payload: task.payload });
  });

  it('未知 Worker 回包保留原 run；新执行者或新 run 无法被旧的确定拒绝清掉', async () => {
    const { task, started, claim } = await activateQueuedToonflow();
    transport.failure = { when: 'transport', error: Object.assign(Error('lost receipt'), { dispatchUncertain: true }) };
    const { triggerCeceliaRun } = await import('../../../executor.js');
    const { restoreUnstartedToonflowTask } = await import('../../../lib/toonflow-dispatch-claim.js');
    const outcome = await triggerCeceliaRun(started, { toonflowDispatchClaim: claim });
    expect(outcome).toMatchObject({ success: true, dispatchUncertain: true, runId: transport.calls[0].runId });
    expect(outcome).not.toHaveProperty('rejectedRunId');
    expect(await restoreUnstartedToonflowTask(getPool(), started, claim, outcome.runId)).toBe(false);
    await getPool().query("UPDATE tasks SET claimed_by='new-owner',claimed_at=NOW() WHERE id=$1", [task.taskId]);
    expect(await restoreUnstartedToonflowTask(getPool(), started, claim, outcome.runId)).toBe(false);
    const { rows: [actual] } = await getPool().query('SELECT * FROM tasks WHERE id=$1', [task.taskId]);
    expect(actual).toMatchObject({ status: 'in_progress', claimed_by: 'new-owner', executor_kind: 'external-worker',
      payload: { ...task.payload, current_run_id: outcome.runId } });
  });

  it('已有 initiative 运行或认领换人后，同 run 的明确拒绝也不能回收新所有权', async () => {
    const { task, started, claim } = await activateQueuedToonflow();
    const { reserveToonflowCodingRun, restoreUnstartedToonflowTask } = await import('../../../lib/toonflow-dispatch-claim.js');
    const reservedRun = randomUUID();
    expect(await reserveToonflowCodingRun(getPool(), started, reservedRun, claim)).toBe(true);
    await seedOwnedActiveV2Run(getPool(), { taskId: task.taskId });
    expect(await restoreUnstartedToonflowTask(getPool(), started, claim, reservedRun)).toBe(false);
    const otherRun = randomUUID();
    await getPool().query(`UPDATE tasks SET claimed_by='successor-owner',claimed_at=NOW(),
      payload=payload || jsonb_build_object('current_run_id',$2::text) WHERE id=$1`, [task.taskId, otherRun]);
    expect(await restoreUnstartedToonflowTask(getPool(), started, claim, reservedRun)).toBe(false);
    const { rows: [actual] } = await getPool().query('SELECT * FROM tasks WHERE id=$1', [task.taskId]);
    expect(actual).toMatchObject({ status: 'in_progress', claimed_by: 'successor-owner', executor_kind: 'external-worker',
      payload: { ...task.payload, current_run_id: otherRun } });
  });
}
