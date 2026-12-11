/** 为单行投影持有会话锁，确保旧快照不能重复创建页面或标记新状态已同步。 */
export function projectionSnapshot(pool, table, row) {
  const key = `notion-projection:${table}:${row.id}`;
  let client, locked = false;
  return {
    get db() { return client; },
    async acquire() {
      client = await pool.connect();
      const lock = await client.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [key]);
      locked = lock.rows[0]?.locked === true;
      if (!locked) return false;
      const current = await client.query(
        `SELECT id FROM ${table} WHERE id=$1 AND updated_at=$2::timestamptz AND notion_id IS NOT DISTINCT FROM $3 AND notion_digest IS NOT DISTINCT FROM $4`,
        [row.id, row.snapshot_updated_at, row.notion_id ?? null, row.notion_digest ?? null]);
      return current.rows.length > 0;
    },
    finish(sql, params) {
      const value = `CASE WHEN updated_at = $${params.length + 1}::timestamptz THEN NOW() ELSE NULL END`;
      return client.query(sql.replace('NOW()', value), [...params, row.snapshot_updated_at]);
    },
    async release() {
      if (!client) return;
      let error;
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
