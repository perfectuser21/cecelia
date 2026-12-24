import { transaction } from '../execution-directory/store.js';
import { releaseDeviceLocksHeldBy } from '../device-lock-helpers.js';
import { blockTask } from '../task-updater.js';
import { recordTaskEventSafe } from './task-event-log.js';
import { recordDispatchResult } from '../dispatch-stats.js';
import { raise } from '../alerting.js';

const message = '由原负责人按 P-Stack 核验原单执行权和分支产出，完成 rebase 并重新验证候选。禁止重新认领或另开任务。';

export async function parkRebase(pool, task, claim, failure) {
  const { payload, result, id } = task;
  const candidate = result?.ship_candidate;
  const detail = {
    ...(typeof failure.detail === 'object' ? failure.detail : {}),
    reason_code: 'needs_rebase',
    actor: result?.coding_pathway_selection?.actor ?? candidate?.actor ?? null,
    branch: payload?.branch ?? failure.detail?.branch,
    old_base_sha: payload?.base_sha ?? failure.detail?.old_base_sha,
    run_id: payload?.current_run_id ?? candidate?.run_id ?? null,
    blocked_at_tick: new Date().toISOString(),
    message,
  };
  let parked = false;
  try {
    const block = await transaction(pool, async db => {
      const released = await db.query(`
        UPDATE tasks SET claimed_by = NULL, claimed_at = NULL
        WHERE id = $1 AND status = 'in_progress'
          AND claimed_by = $2 AND claimed_at = $3::timestamptz
          AND payload IS NOT DISTINCT FROM $4::jsonb AND result IS NOT DISTINCT FROM $5::jsonb
          AND NOT EXISTS (SELECT 1 FROM task_leases WHERE task_id=$1 AND released_at IS NULL)`,
      [id, claim.claimer, claim.claimStamp, payload, result ?? null]);
      if (released.rowCount !== 1) return null;
      const blocked = await blockTask(id, { reason: 'needs_rebase', detail, completionDb: db });
      if (!blocked.success || blocked.task === null) throw Error(blocked.error ?? 'needs_rebase_park_failed');
      if (payload?.device_serial) await releaseDeviceLocksHeldBy(id, db);
      return blocked;
    });
    parked = block !== null;
    await block?.afterCommit?.();
  } catch (error) {
    console.error(`[dispatch] needs_rebase task=${id}: ${error.message}`);
  }
  await recordTaskEventSafe(pool, id, 'failed_dispatch', {
    reason: 'needs_rebase', reason_code: 'needs_rebase', parked,
    error: String(failure.error || '').slice(0, 300) || null, config_error: !!failure.configError,
  });
  try {
    if (parked) await raise('P3', 'needs_rebase', `task ${id} ${message}`);
    else await raise('P2', 'needs_rebase_park_failed', `task ${id} 未确认执行权或停放结果，须读回原单`);
  } catch (error) {
    console.error(`[dispatch] needs_rebase alert task=${id}: ${error.message}`);
  }
  try { await recordDispatchResult(pool, false, 'needs_rebase', undefined, id); }
  catch (error) { console.error(`[dispatch] needs_rebase stats task=${id}: ${error.message}`); }
  return { dispatched: false, reason: 'needs_rebase', task_id: id, parked };
}
