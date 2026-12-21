import { isAudioPlanFailure, readAudioPlanCaller } from '../lib/audio-source-plan-authority.js';
/**
 * task-lease.js 路由 — 统一领单租约的心跳与释放（派发总闸 G，任务 c5f6e683）。
 * 挂在 /api/brain/tasks 下（经 task-tasks.js router.use）：
 *   POST /:id/heartbeat      { claimer, lease_seconds? } → 200 { ok, lease_until } | 409 { error:'lease_lost' }
 *   POST /:id/lease/release  { claimer, reason? }         → 200 { released }
 * 409 lease_lost = 认领已换人 / 任务已终态 / 租约已被 Brain 回收（回队或判 lost）——执行者必须立即停手、不再回写。
 * 认领本身仍是 POST /:id/claim（带 lease_seconds / on_lease_expire 即落租约）。
 */
import { Router } from 'express';
import { finishTaskLease } from '../lib/task-lease-finish.js';
import pool from '../db.js';
import { claimTaskWithLease, heartbeatTaskLease, releaseTaskLease } from '../lib/task-lease.js';

const router = Router();

// POST /tasks/:id/claim — C1 atomic claim，防止并行 dispatch 重复派发。
// 统一领单（派发总闸 G，任务 c5f6e683）：外部执行者带 lease_seconds（30~14400）即落租约，
// 之后 POST /tasks/:id/heartbeat 续约；on_lease_expire=auto|requeue|fail 指定过期处置（默认按任务类型语义）。
// start:true 要求 lease_seconds，同事务领取并进入 in_progress；默认保持旧状态。
// 返回 200 表示 claim 成功（带租约时含 lease_until）；返回 409 表示无法领取。
router.post('/:id/claim', async (req, res) => {
  try {
    const { claimer, executor_kind: executorKind, lease_seconds: leaseSeconds, on_lease_expire: onExpire, start } = req.body || {};
    const r = await claimTaskWithLease(pool, {
      taskId: req.params.id, claimer, executorKind, leaseSeconds, onExpire, start,
      audioPlanCaller: readAudioPlanCaller(req),
    });
    res.status(r.status).json(r.body);
  } catch (err) {
    if (isAudioPlanFailure(err) || (err.status && (err.code?.startsWith('canvas_') || err.code === 'agent_repo_unsupported'))) {
      return res.status(err.status).json({ error: err.code });
    }
    res.status(500).json({ error: 'Failed to claim task', details: err.message });
  }
});


router.post('/:id/heartbeat', async (req, res) => {
  try {
    const { claimer, lease_seconds: leaseSeconds, claim_epoch: claimEpoch, pstack_owner: pstackOwner } = req.body || {};
    if (!claimer) return res.status(400).json({ error: 'claimer is required' });
    const r = await heartbeatTaskLease(pool, { taskId: req.params.id, claimer, leaseSeconds, claimEpoch, pstackOwner, audioPlanCaller: readAudioPlanCaller(req) });
    if (!r.ok) {
      return res.status(409).json({ error: 'lease_lost', status: r.task?.status ?? null, claimed_by: r.task?.claimed_by ?? null });
    }
    res.json({ ok: true, ...(r.pstackOwner && { pstack_owner: r.pstackOwner }), lease_until: r.lease.lease_until, lease_seconds: r.lease.lease_seconds, heartbeat_count: r.lease.heartbeat_count });
  } catch (err) {
    if (isAudioPlanFailure(err)) return res.status(err.status).json({ error: err.code });
    res.status(500).json({ error: 'Failed to heartbeat lease', details: err.message });
  }
});

router.post('/:id/lease/release', async (req, res) => {
  try {
    const { claimer, reason, claim_epoch: claimEpoch } = req.body || {};
    if (!claimer) return res.status(400).json({ error: 'claimer is required' });
    res.json(await releaseTaskLease(pool, { taskId: req.params.id, claimer, reason, claimEpoch, audioPlanCaller: readAudioPlanCaller(req) }));
  } catch (err) {
    if (isAudioPlanFailure(err)) return res.status(err.status).json({ error: err.code });
    res.status(500).json({ error: 'Failed to release lease', details: err.message });
  }
});

router.post('/:id/lease/finish', async (req, res) => {
  try {
    const { claimer, claim_epoch: claimEpoch, status, result } = req.body || {};
    const response = await finishTaskLease(pool, { taskId: req.params.id, claimer, claimEpoch, status, result });
    res.status(response.status).json(response.body);
  } catch { res.status(503).json({ error: 'lease_finish_unavailable' }); }
});

export default router;
