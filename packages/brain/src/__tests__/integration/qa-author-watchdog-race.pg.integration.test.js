import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { qaAuthorRaceFixture } from '../helpers/qa-author-race-fixture.js';

const boundary = vi.hoisted(() => ({ query: vi.fn(), connect: vi.fn() }));
vi.mock('../../db.js', () => ({ default: boundary }));
vi.mock('child_process', () => ({ spawn: vi.fn(), execSync: vi.fn(() => '0\n') }));
vi.mock('../../task-router.js', () => ({ getInternalTaskHandler: vi.fn(() => null), getTaskLocation: vi.fn(() => 'us') }));
let fixture, db, subject, snapshot, probe, startup, suspects;
beforeAll(async () => {
  const executor = await import('../../executor.js');
  probe = executor.probeTaskLiveness; startup = executor.syncOrphanTasksOnStartup; suspects = executor.suspectProcesses;
});
beforeEach(async () => {
  ({ fixture, db, subject, snapshot } = await qaAuthorRaceFixture());
  const { parent } = subject;
  boundary.query.mockReset(); boundary.connect.mockImplementation(() => db.connect());
  boundary.query.mockImplementation(async (sql, params) => {
    if (/FROM tasks\s+WHERE status = 'in_progress'/.test(sql)) return { rows: [snapshot] };
    if (/SELECT payload, task_type, project_id/.test(sql)) throw new Error('unsafe requeue path reached');
    if (/JOIN work_routing_receipts r ON r.task_id=c.id/.test(sql)) {
      const response = await db.query(sql, params);
      await db.query('UPDATE tasks SET result=$2 WHERE id=$1',[parent.id,parent.result]);
      return response;
    }
    return { rows: [], rowCount: 0 };
  });
  suspects.clear();
});
afterEach(async () => { suspects.clear(); if (fixture) await fixture.close(); });

describe('QA 作者父候选并发保护', { concurrent: false }, () => {
  it.each(['probe','probe-error','startup'])('%s 在父候选恢复有效时不得回队或清 owner', async mode => {
    if (mode === 'probe-error') {
      await db.query("UPDATE tasks SET error_message='old error' WHERE id=$1",[subject.child.id]);
      snapshot = (await db.query('SELECT *,xmin::text AS task_version FROM tasks WHERE id=$1',[subject.child.id])).rows[0];
    }
    if (mode.startsWith('probe')) {
      suspects.set(subject.child.id,{ firstSeen: new Date(Date.now()-300000).toISOString(),tickCount:1 });
      await probe();
    } else await startup();
    const row = (await db.query('SELECT status,claimed_by FROM tasks WHERE id=$1',[subject.child.id])).rows[0];
    expect(row).toEqual({ status:'in_progress', claimed_by:subject.child.claimed_by });
  });
});

// 只把扫描范围收窄到本例子任务，读写、版本与路由判断都走真实 PG。
async function scanOne(mode, afterRead = async () => {}) {
  const { id } = subject.child;
  boundary.query.mockImplementation(async (sql, params) => {
    if (!/FROM tasks\s+WHERE status = 'in_progress'/.test(sql)) return db.query(sql, params);
    const result = await db.query('SELECT * FROM (' + sql + ') AS scanned WHERE id=$1', [id]);
    expect(result.rows).toHaveLength(1);
    await afterRead();
    return result;
  });
  if (mode === 'startup') return startup();
  suspects.set(id, { firstSeen: new Date(Date.now() - 300000).toISOString(), tickCount: 1 });
  await probe();
}

describe.each(['startup', 'probe'])('%s 正式入口的回队边界', mode => {
  it.each(['普通测试生成', '伪造路由', '过期候选', '错绑作者', '已替换路由'])('%s 不能获得远端活性豁免', async kind => {
    const { child, parent, receipt } = subject;
    if (kind !== '过期候选') await db.query('UPDATE tasks SET result=$2 WHERE id=$1', [parent.id, parent.result]);
    if (kind === '普通测试生成') {
      await db.query("UPDATE tasks SET payload='{}', claimed_by=NULL, executor_kind='codex-review', parent_task_id=NULL WHERE id=$1", [child.id]);
    } else if (kind === '伪造路由') {
      await db.query("UPDATE work_routing_receipts SET source_id='forged' WHERE id=$1", [receipt.id]);
    } else if (kind === '错绑作者') {
      await db.query("UPDATE tasks SET payload=jsonb_set(payload,'{registered_qa_author,author_task_id}',to_jsonb(gen_random_uuid())) WHERE id=$1", [child.id]);
    } else if (kind === '已替换路由') {
      await db.query('INSERT INTO work_routing_receipts(id,task_id,supersedes_receipt_id) VALUES(gen_random_uuid(),$1,$2)', [child.id,receipt.id]);
    }
    await scanOne(mode);
    const { rows: [row] } = await db.query('SELECT status,claimed_by,payload FROM tasks WHERE id=$1', [child.id]);
    expect(row.status).toBe('queued');
    if (mode === 'probe') expect(row.claimed_by).toBeNull();
    else expect(row.payload.watchdog_retry_count).toBe(0);
  });

  it.each(['执行者接管', '仅版本更新'])('扫描过期候选后%s，不覆盖新行', async change => {
    const { id } = subject.child;
    const read = async () => (await db.query('SELECT *,xmin::text AS version FROM tasks WHERE id=$1', [id])).rows[0];
    let latest;
    await scanOne(mode, async () => {
      if (change === '执行者接管') await db.query("UPDATE tasks SET claimed_by='next-owner' WHERE id=$1", [id]);
      else await db.query("UPDATE tasks SET title='fresh' WHERE id=$1", [id]);
      latest = await read();
      expect(latest.version).not.toBe(snapshot.task_version);
    });
    expect(latest).toBeDefined();
    expect(await read()).toEqual(latest);
    expect((await db.query('SELECT id FROM task_events WHERE task_id=$1',[id])).rows).toHaveLength(0);
  });
});
