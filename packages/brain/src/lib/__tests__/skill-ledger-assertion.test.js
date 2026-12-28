import { describe, it, expect, vi } from 'vitest';
import { buildSkillLedgerAssertion, SCAN_STALE_HOURS } from '../skill-ledger-assertion.js';

function pool({ state = { last_ok_at: new Date().toISOString() }, deadBound = [], failWrite = false } = {}) {
  const writes = [];
  return {
    writes,
    query: vi.fn(async (sql, params) => {
      if (sql.includes("key = 'skill_inventory_state'")) return { rows: state ? [{ value_json: state }] : [] };
      if (sql.includes('FROM ops_skills')) throw new Error('不应查询已退役的来源');
      if (sql.includes('task_types')) return { rows: deadBound };
      if (sql.includes('INSERT INTO skill_drift_alerts')) {
        if (failWrite) throw new Error('db down');
        writes.push(params);
        return { rows: [] };
      }
      return { rows: [] };
    }),
  };
}

describe('buildSkillLedgerAssertion', () => {
  it('扫描从未成功 → ok + degraded，不查账不落账', async () => {
    const p = pool({ state: null });
    const a = await buildSkillLedgerAssertion(p);
    expect(a).toMatchObject({ key: 'skill_ledger_consistency', ok: true, degraded: true });
    expect(p.writes).toEqual([]);
  });

  it('扫描正常且绑定可用时不读退役来源，也不告警', async () => {
    const p = pool();
    const a = await buildSkillLedgerAssertion(p);
    expect(a.ok).toBe(true);
    expect(a.degraded).toBeFalsy();
    expect(a.detail).not.toMatch(/ops_skills|openclaw/i);
    expect(p.writes).toEqual([]);
  });

  it('已下线和断链的派发绑定均告警，按同一日期和名称更新汇总行', async () => {
    const p = pool({ deadBound: [
      { name: 'prd-review', presence: 'broken' },
      { name: 'talk', presence: 'gone' },
    ] });
    const a = await buildSkillLedgerAssertion(p);
    expect(a.ok).toBe(false);
    expect(a.detail).toContain('prd-review(broken)');
    expect(a.detail).toContain('talk(gone)');
    expect(p.writes).toHaveLength(1);
    expect(p.writes[0][0]).toBe('__skill_ledger_count__');
    expect(p.writes[0][1]).not.toMatch(/ops/);
    expect(p.writes[0][2]).toBe('派发绑定失效=2');
    expect(p.query.mock.calls.at(-1)[0]).toMatch(/ON CONFLICT \(skill_name, drift_date\)\s+DO UPDATE/);
  });

  it('skill_drift_alerts 落账失败仍拒绝通过，报告失败且不向外抛错', async () => {
    const p = pool({ deadBound: [{ name: 'talk', presence: 'gone' }], failWrite: true });
    const a = await buildSkillLedgerAssertion(p);
    expect(a.ok).toBe(false);
    expect(a.detail).not.toContain('已记入');
    expect(a.detail).toContain('落账失败');
  });

  it('扫描停更超 SCAN_STALE_HOURS（27h 前成功）→ 红，detail 含「扫描停更」与小时数', async () => {
    const now = Date.parse('2026-09-30T03:00:00Z');
    const p = pool({ state: { last_ok_at: '2026-09-29T00:00:00Z', last_error: 'ssh timeout' } });
    const a = await buildSkillLedgerAssertion(p, { now });
    expect(a.ok).toBe(false);
    expect(a.detail).toContain('扫描停更');
    expect(a.detail).toContain('27');
    expect(p.writes).toHaveLength(1);
    expect(p.writes[0][0]).toBe('__skill_ledger_count__');
    expect(p.writes[0][1]).toContain('扫描停更=27h');
    expect(p.writes[0][2]).toContain('last_error=ssh timeout');
  });

  it('扫描 25h 前成功（未超阈值）→ 不因停更而红', async () => {
    const now = Date.parse('2026-09-30T01:00:00Z');
    const p = pool({ state: { last_ok_at: '2026-09-29T00:00:00Z' } });
    const a = await buildSkillLedgerAssertion(p, { now });
    expect(a.ok).toBe(true);
    expect(a.detail).not.toContain('扫描停更');
  });

  it('SCAN_STALE_HOURS 导出为 26', () => {
    expect(SCAN_STALE_HOURS).toBe(26);
  });
});
