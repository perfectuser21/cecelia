// 轮转失败页，避免一批已删除页面持续占满名额。进程重启后从头扫描待同步行。
const cursors = new WeakMap();

function pageKey(value) {
  if (typeof value !== 'string') return null;
  return /^(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.test(value)
    ? value.replaceAll('-', '').toLowerCase() : value;
}

export async function pushRetiredSchedules(pool, token, notionReq, logSyncError, deadline) {
  if (Date.now() >= deadline) return;
  const { rows } = await pool.query(
    `SELECT id, notion_id, updated_at::text AS revision
       FROM ops_schedule_entries
      WHERE source = 'openclaw' AND active = FALSE
        AND NULLIF(btrim(notion_id), '') IS NOT NULL
        AND (notion_synced_at IS NULL OR updated_at > notion_synced_at)
      ORDER BY (id > $1) DESC, id
      LIMIT 10`,
    [cursors.get(pool) ?? 0],
  );

  for (const row of rows) {
    if (Date.now() >= deadline) return;
    cursors.set(pool, row.id);
    try {
      // 退役页只改既有状态，404 也保留历史映射，不能触发通用投影的建页逻辑。
      const page = await notionReq(token, `/pages/${row.notion_id}`, 'PATCH', {
        properties: { Status: { select: { name: 'offline' } } },
      });
      if (!page?.id || pageKey(page.id) !== pageKey(row.notion_id) || page.archived || page.in_trash
          || page.properties?.Status?.select?.name !== 'offline') {
        throw new Error('未收到原排程页面的离线状态确认');
      }
      await pool.query(
        `UPDATE ops_schedule_entries SET notion_synced_at = NOW(), notion_digest = NULL
          WHERE id = $1 AND notion_id = $2 AND updated_at = $3
            AND source = 'openclaw' AND active = FALSE`,
        [row.id, row.notion_id, row.revision],
      );
    } catch (err) {
      await logSyncError(pool, `[ops-push] 退役排程 ${row.id} 同步失败: ${err.message}`);
    }
  }
}
