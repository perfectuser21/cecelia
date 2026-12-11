/**
 * notion-projection-engine.js — 统一推送引擎（三面模型 PR②a，决策 297ffee5）
 *
 * 一根主动脉替代九份复制粘贴：调用方只负责「选哪些行」与「行→Notion properties」，
 * 引擎负责 指纹比对 / PATCH 或 POST / 回写 id·指纹·synced / 404·回收站·错库自愈 / stale relation 止损。
 * 指纹按将要发送的 properties 计算（键序无关），存 <table>.notion_digest；
 * 指纹相同不打 Notion——这是防限流、也是"改了就同步、没改不重推"的判据。
 */
import { createHash } from 'node:crypto';

/** 稳定序列化（键排序）后 sha1 */
export function propsDigest(properties, children) {
  const stable = (v) => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === 'object') {
      return Object.keys(v).sort().reduce((o, k) => { o[k] = stable(v[k]); return o; }, {});
    }
    return v;
  };
  const payload = JSON.stringify({ p: stable(properties || {}), c: children ? stable(children) : null });
  return createHash('sha1').update(payload).digest('hex');
}

/** 注册表优先取库 id：brain_table 对应且 direction∈{push,both} 且 active；缺则回退常量 */
export async function resolveDbId(pool, table, fallbackDbId = null) {
  try {
    const { rows } = await pool.query(
      `SELECT notion_db_id FROM notion_projection_map
        WHERE brain_table = $1 AND direction IN ('push','both') AND status = 'active'
        ORDER BY title LIMIT 1`, [table]);
    if (rows[0]?.notion_db_id) return rows[0].notion_db_id;
  } catch { /* 注册表未落表（未 promote）时静默回退 */ }
  return fallbackDbId;
}

/**
 * 400 schema 不符 = notion_id 指向「错库」页面（legacy 遗留绑错库），
 * 属性名/类型对不上 → 解绑重建才是出路，重试一万次也不会成功。
 * 2026-09-16 实证：249 条 legacy 行每轮重试刷屏（269 次/2h 日志噪音）。
 */
export function isWrongDatabaseError(err) {
  const m = err?.message || '';
  return /400/.test(m) && /is not a property that exists|is expected to be/.test(m);
}

/**
 * 页不可用 = 404（被删）或 400「archived ancestor」（页或所在库进了回收站）。
 * 后者 PATCH 永远失败，只能视同 404：清 id + 指纹，下轮 POST 重建。
 */
export function isPageGoneError(err) {
  const m = err?.message || '';
  return /404/.test(m) || /archived ancestor/i.test(m);
}

/**
 * 推送一批行。
 * @param {object} pool
 * @param {string} token
 * @param {object} o
 * @param {string|Function} o.table 真身表名（用于回写）；或 (row) => 表名
 * @param {string}   o.dbId           目标 Notion 库 id
 * @param {object[]} o.rows           已选出的行（需含 id / notion_id / notion_digest）
 * @param {Function} o.buildProps     (row) => properties
 * @param {Function} [o.buildChildren] (row) => children blocks（仅创建时附带）
 * @param {Function} [o.syncBody] (row,pageId) => 正文同步并读回；成功后才标整行完成
 * @param {boolean} [o.snapshotGuard] 行含数据库原样的 snapshot_updated_at；逐行串行并保护快照
 * @param {number} [o.budgetMs] 本批预算，未开始的行不触碰
 * @param {Function} o.notionReq      (token, path, method, body) => json
 * @param {Function} [o.logSyncError] (pool, msg)
 * @param {Function} [o.isStaleRelationError] (err) => bool
 * @param {Function} [o.isWrongDatabaseError] (err) => bool
 * @param {Function} [o.onFatal]      (err) => bool  返回 true 表示整批终止（如 ops 库不可达）
 * @param {string}   [o.label]        日志前缀
 */
export async function pushRegisteredRows(pool, token, o) {
  const {
    table, dbId, rows, buildProps, buildChildren, notionReq, syncBody, snapshotGuard = false, snapshotTaskRelation = false, budgetMs=Infinity,
    logSyncError = async () => {}, isStaleRelationError = () => false,
    isWrongDatabaseError = () => false, onFatal = () => false, label = typeof table === 'function' ? 'rows' : table,
  } = o;
  // table 可以是函数：同一批行落在不同真身表时（价值流 / 能力）按行取回写表名
  const tableFor = (row) => (typeof table === 'function' ? table(row) : table);
  const stat = { created: 0, patched: 0, skipped: 0, failed: 0, cleared: 0 };
  const deadline=Date.now()+budgetMs;
  for (const r of rows) {
    if(Date.now()>=deadline)break;
    let client, locked = false;
    let db = pool;
    let properties,bodyPhase=false;
    try {
      if (snapshotGuard) {
        client = await pool.connect();
        db = client;
        const lock = await db.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [`notion-projection:${tableFor(r)}:${r.id}`]);
        locked = lock.rows[0]?.locked === true;
        if (!locked) continue;
        const current = await db.query(`SELECT id FROM ${tableFor(r)} WHERE id=$1 AND updated_at=$2::timestamptz AND notion_id IS NOT DISTINCT FROM $3 AND notion_digest IS NOT DISTINCT FROM $4`,
          [r.id, r.snapshot_updated_at, r.notion_id ?? null, r.notion_digest ?? null]);
        if (!current.rows.length) continue;
      }
      const synced = snapshotGuard ? `CASE WHEN updated_at = $SNAP::timestamptz THEN NOW() ELSE NULL END` : 'NOW()';
      const finish = async (sql, params) => {
        let expression = synced.replaceAll('$SNAP', `$${params.length + 1}`);
        const values = snapshotGuard ? [...params, r.snapshot_updated_at] : [...params];
        if (snapshotGuard && snapshotTaskRelation) {
          const offset = values.length;
          expression = expression.replace(' THEN NOW()', ` AND EXISTS (SELECT 1 FROM tasks t WHERE t.id=task_runs.task_id AND t.notion_id IS NOT DISTINCT FROM $${offset + 1} AND t.tenant_id IS NOT DISTINCT FROM $${offset + 2} AND t.payload IS NOT DISTINCT FROM $${offset + 3}::jsonb) THEN NOW()`);
          values.push(r.task_page_id ?? null, r.task_tenant_id ?? null, r.task_payload == null ? null : JSON.stringify(r.task_payload));
        }
        if (!snapshotGuard || !snapshotTaskRelation) return db.query(sql.replace('NOW()', expression), values);
        // 等待关联身份写入事务释放 Run 行锁后，再以新的语句快照核对 Task；
        // 否则 UPDATE 在行锁等待前取到的旧快照会漏看已提交的身份变化。
        await db.query('BEGIN');
        try {
          await db.query(`SELECT id FROM ${tableFor(r)} WHERE id=$1 FOR UPDATE`, [r.id]);
          const result = await db.query(sql.replace('NOW()', expression), values);
          await db.query('COMMIT');
          return result;
        } catch (error) {
          await db.query('ROLLBACK').catch(() => {});
          throw error;
        }
      };
      properties = buildProps(r);
      const digest = propsDigest(properties);
      if (r.notion_id && r.notion_digest === digest) {
        if(syncBody){bodyPhase=true;await syncBody(r,r.notion_id);bodyPhase=false;}
        // 指纹同：不打 Notion；但要把 synced 抬到现在，否则 updated_at > notion_synced_at 的行
        // 会在每轮 LIMIT 里永久占位，把别的行饿死
        await finish(`UPDATE ${tableFor(r)} SET notion_synced_at = NOW() WHERE id = $1`, [r.id]).catch(() => {});
        stat.skipped++; continue;
      }
      if (r.notion_id) {
        await notionReq(token, `/pages/${r.notion_id}`, 'PATCH', { properties });
        if(syncBody){bodyPhase=true;await syncBody(r,r.notion_id);bodyPhase=false;}
        await finish(
          `UPDATE ${tableFor(r)} SET notion_digest = $2, notion_synced_at = NOW() WHERE id = $1`, [r.id, digest]);
        stat.patched++;
      } else {
        const children = buildChildren ? buildChildren(r) : undefined;
        const page = await notionReq(token, '/pages', 'POST',
          { parent: { database_id: dbId }, properties, ...(children?.length ? { children } : {}) });
        if(syncBody){
          // 正文失败也必须保留新页身份，重试沿用该页；未核验正文不能标完整同步。
          await db.query(`UPDATE ${tableFor(r)} SET notion_id=$2, notion_synced_at=NULL WHERE id=$1`,[r.id,page.id]);
          bodyPhase=true;await syncBody(r,page.id);bodyPhase=false;
        }
        await finish(
          `UPDATE ${tableFor(r)} SET notion_id = $2, notion_digest = $3, notion_synced_at = NOW() WHERE id = $1`,
          [r.id, page.id, digest]);
        stat.created++;
      }
    } catch (err) {
      if (!bodyPhase && onFatal(err)) { stat.failed++; return stat; }
      // 子块404或正文schema错误不能证明Run页已消失；保留页ID重试。
      if (!bodyPhase && ((isPageGoneError(err) && r.notion_id) || isWrongDatabaseError(err))) {
        await db.query(`UPDATE ${tableFor(r)} SET notion_id = NULL, notion_digest = NULL WHERE id = $1`, [r.id]).catch(() => {});
        stat.cleared++;
        continue;
      }
      if(syncBody)await db.query(`UPDATE ${tableFor(r)} SET ${bodyPhase?'notion_digest=NULL, ':''}notion_synced_at=NULL WHERE id=$1`,[r.id]).catch(()=>{});
      stat.failed++;
      console.warn(`[notion-push-sync] ${label} ${r.id} 推送失败: ${err.message}`);
      await logSyncError(pool, err.message);
      if (isStaleRelationError(err) && !syncBody) {
        await pool.query(`UPDATE ${tableFor(r)} SET notion_synced_at = NOW() WHERE id = $1`, [r.id]).catch(() => {});
      }
    } finally {
      if (client) {
        let unlockError;
        if (locked) {
          try {
            const result = await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked', [`notion-projection:${tableFor(r)}:${r.id}`]);
            if (result.rows[0]?.unlocked !== true) unlockError = new Error('projection advisory lock was not released');
          } catch (err) { unlockError = err; }
        }
        client.release(unlockError);
      }
    }
  }
  return stat;
}
