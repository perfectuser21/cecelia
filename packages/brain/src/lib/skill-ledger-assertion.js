/**
 * 守夜 A6 核对现役技能扫描时效和派发绑定。
 * 首次扫描成功前暂不判定。停更或绑定失效时按日更新一条汇总告警。
 */
export const SKILL_LEDGER_KEY = 'skill_ledger_consistency';
// 扫描（skill-inventory-sync）last_ok_at 存在但连续失败超过这么久 → 停更本身就是红（A6 之前只看「有没有成功过」，
// 看不出「成功过之后一直挂」；决策见终审要求，任务 skill-ledger-projection-pr1）。
export const SCAN_STALE_HOURS = 26;
const LABEL = 'skill 账本一致性';
const SHOW = 8;

async function upsertLedgerAlert(q, ssotVersion, snapshotVersion) {
  let alertLogged = false;
  await q.query(
    `INSERT INTO skill_drift_alerts (skill_name, ssot_version, snapshot_version, drift_date)
     VALUES ($1, $2, $3, CURRENT_DATE)
     ON CONFLICT (skill_name, drift_date)
     DO UPDATE SET ssot_version = EXCLUDED.ssot_version, snapshot_version = EXCLUDED.snapshot_version, detected_at = NOW()`,
    ['__skill_ledger_count__', ssotVersion, snapshotVersion],
  ).then(() => {
    alertLogged = true;
  }).catch((err) => {
    console.error('[skill-ledger] skill_drift_alerts 落账失败：' + err.message);
  });
  return alertLogged;
}

export async function buildSkillLedgerAssertion(q, { now = Date.now() } = {}) {
  const st = await q.query(`SELECT value_json FROM working_memory WHERE key = 'skill_inventory_state'`);
  let state = st?.rows?.[0]?.value_json;
  if (typeof state === 'string') { try { state = JSON.parse(state); } catch { state = null; } }
  if (!state?.last_ok_at) {
    return { key: SKILL_LEDGER_KEY, label: LABEL, ok: true, degraded: true, detail: 'skill 扫描（skill-inventory-sync）尚未成功跑过，账本一致性暂不判' };
  }

  const staleHours = Math.floor((now - Date.parse(state.last_ok_at)) / 3600_000);
  const stale = staleHours > SCAN_STALE_HOURS;

  const deadBound = (await q.query(
    `SELECT name, presence FROM skill_registry
      WHERE task_types <> '{}' AND presence IN ('gone', 'broken') ORDER BY name`)).rows;

  const ok = !stale && deadBound.length === 0;
  if (ok) {
    return { key: SKILL_LEDGER_KEY, label: LABEL, ok: true, detail: '技能扫描未停更，派发绑定无下线或断链' };
  }

  const parts = [];
  if (stale) parts.push(`skill 扫描停更 ${staleHours} 小时（last_ok_at=${state.last_ok_at}）`);
  if (deadBound.length) parts.push(`派发绑定指向已下线/断链 ${deadBound.length} 个：${deadBound.slice(0, SHOW).map((r) => `${r.name}(${r.presence})`).join('、')}`);

  const ssotVersion = stale ? `扫描停更=${staleHours}h` : '派发绑定应全部可用';
  const snapshotVersion = stale
    ? `last_error=${state.last_error ? String(state.last_error).slice(0, 80) : '无'}`
    : `派发绑定失效=${deadBound.length}`;
  const alertLogged = await upsertLedgerAlert(q, ssotVersion, snapshotVersion);
  const alertDetail = alertLogged ? '；已记入 skill_drift_alerts' : '；skill_drift_alerts 落账失败（见日志）';
  return { key: SKILL_LEDGER_KEY, label: LABEL, ok: false, detail: `账实分叉：${parts.join('；')}${alertDetail}` };
}
