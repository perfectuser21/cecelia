import { reconcileManagedCodingExit } from './managed-coding-exit-reconcile.js';

export function createManagedCodingExitReaper({ reconcile = reconcileManagedCodingExit } = {}) {
  let cursor = null;
  return async pool => {
    const { rows } = await pool.query(`
      SELECT id, claimed_at::text AS claimed_at FROM tasks
      WHERE task_type='codex_dev' AND status='in_progress' AND executor_kind='external-worker'
        AND payload->'map_scope' @> '["toonflow_managed_coding"]'::jsonb
        AND payload->>'current_run_id' IS NOT NULL AND claimed_by IS NOT NULL AND claimed_at IS NOT NULL
        AND NOT COALESCE(result ? 'ship_candidate', false)
        AND claimed_at < NOW() - interval '2 minutes'
        AND ($1::timestamptz IS NULL OR (claimed_at,id) > ($1::timestamptz,$2::uuid))
      ORDER BY claimed_at ASC,id ASC LIMIT 10`, [cursor?.claimed_at ?? null, cursor?.id ?? null]);
    cursor = rows.length === 10 ? rows.at(-1) : null;
    for (const row of rows) {
      try { await reconcile({ pool, taskId: row.id }); }
      catch (error) { console.warn('[managed-coding-exit] reconcile failed:', error.message); }
    }
  };
}
