/** 为单行投影持有会话锁，确保旧快照不能重复创建页面或标记新状态已同步。 */
export function projectionSnapshot(pool, table, row, checkTask=false) {
  const key = `notion-projection:${table}:${row.id}`;
  let client, locked = false, lockUncertain = false;
  return {
    get db() { return client; },
    async acquire() {
      client = await pool.connect();
      lockUncertain = true;
      const lock = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [key]);
      if (typeof lock.rows[0]?.locked !== 'boolean') throw new Error('projection advisory lock result is uncertain');
      locked = lock.rows[0].locked;
      lockUncertain = false;
      if (!locked) return false;
      const current = await client.query(
        `SELECT id FROM ${table} WHERE id=$1 AND updated_at=$2::timestamptz AND notion_id IS NOT DISTINCT FROM $3 AND notion_digest IS NOT DISTINCT FROM $4`,
        [row.id, row.snapshot_updated_at, row.notion_id ?? null, row.notion_digest ?? null]);
      return current.rows.length > 0;
    },
    async finish(sql, params) {
      const values = [...params, row.snapshot_updated_at];
      const current = `updated_at = $${values.length}::timestamptz`;
      const update = condition => client.query(sql.replace('NOW()', `CASE WHEN ${condition} THEN NOW() ELSE NULL END`), values);
      if (!checkTask) return update(current);
      // 只在数据库写回阶段锁关联任务，等待正在修改任务页的事务提交后再核对。
      await client.query('BEGIN');
      try {
        await client.query('SELECT id FROM tasks WHERE id=$1 FOR SHARE', [row.task_id]);
        const i = values.length;
        values.push(row.task_page_id ?? null, row.task_tenant_id ?? null, row.task_payload == null ? null : JSON.stringify(row.task_payload));
        const result = await update(`${current} AND EXISTS (SELECT 1 FROM tasks t WHERE t.id=task_runs.task_id
          AND t.notion_id IS NOT DISTINCT FROM $${i+1} AND t.tenant_id IS NOT DISTINCT FROM $${i+2}
          AND t.payload IS NOT DISTINCT FROM $${i+3}::jsonb)`);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try { await client.query('ROLLBACK'); } catch { lockUncertain = true; }
        throw err;
      }
    },
    async release() {
      if (!client) return;
      let error = lockUncertain ? new Error('projection advisory lock result is uncertain') : undefined;
      if (locked) {
        try {
          const result = await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked', [key]);
          if (result.rows[0]?.unlocked !== true) error = new Error('projection advisory lock was not released');
        } catch (err) { error = err; }
      }
      client.release(error);
    },
  };
}
