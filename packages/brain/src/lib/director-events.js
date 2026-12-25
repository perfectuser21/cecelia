export function requiresDirectorRead(task) {
  return Boolean(task.payload?.director_request) || task.payload?.director_read_policy != null;
}

export async function recordDirectorPending(db, id, code) {
  await db.query(`INSERT INTO task_events(task_id,event_type,payload,created_at)
    VALUES ($1,'director_delivery_pending',jsonb_build_object('code',$2::text),NOW())`, [id, code]);
  return { success: true };
}

export async function lockCallbackTask(db, id, runId) {
  const { rows } = await db.query(`SELECT id, payload->>'director_request' AS director_request,
    payload->>'current_run_id' AS run_id, status FROM tasks WHERE id=$1 FOR UPDATE`, [id]);
  const task = rows[0];
  return task?.director_request === 'true' && task.status === 'in_progress' && runId && task.run_id === runId;
}
