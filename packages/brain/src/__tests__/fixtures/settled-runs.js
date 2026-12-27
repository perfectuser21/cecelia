import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createPastRunReaper } from '../../lib/managed-coding-past-runs.js';
import { countAutoDispatchInProgress } from '../../lib/slot-ownership-count.js';

async function settle({ db, id, run }, code = 0, account = 'team6') {
  const old = randomUUID();
  await db.query(`INSERT INTO task_runs(task_id,run_id,status,context,result,started_at)
    SELECT task_id,$2,'running',jsonb_set(jsonb_set(context,'{coding_launch,run_id}',to_jsonb($2::text)),
      '{coding_launch,account_id}',to_jsonb($3::text)),
      '{}',started_at-interval '2 hours' FROM task_runs WHERE run_id=$1`, [run, old, account]);
  await createPastRunReaper({ emit: vi.fn(), inspect: async ({ pool, ...identity }) => ({
    ...identity, schema_version:'fleet-coding-inspect/v1', status:'exited', exit_code:code,
  }) })(db);
  const proof = await db.query(`SELECT FROM task_runs o JOIN task_events e ON e.task_id=o.task_id
    AND e.event_type='managed_coding_exit_settled' AND e.payload=o.result->'managed_coding_exit'
    AND e.created_at=o.ended_at AND e.xmin=o.xmin
    JOIN task_runs c ON c.run_id=$3 WHERE o.task_id=$1 AND o.run_id=$2 AND o.ended_at>c.started_at`, [id, old, run]);
  expect(proof.rowCount).toBe(1);
  return old;
}

export function settledRunCases({ pendingExit, task, select, pool }) {
  async function setup() {
    const peer = await pendingExit();
    await peer.db.query(`CREATE TABLE workflows(id uuid,status text);
      ALTER TABLE system_registry ADD COLUMN type text;
      ALTER TABLE tasks ADD COLUMN parent_task_id uuid, ADD COLUMN trigger_source text;
      ALTER TABLE task_leases ADD COLUMN source text, ADD COLUMN IF NOT EXISTS claimer text, ADD COLUMN IF NOT EXISTS claimed_at timestamptz;
      UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,branch}',payload->'branch') ||
        jsonb_build_object('ship_terminal',(result->'ship_candidate') - ARRAY['current_run_id','stage','merged']
          || jsonb_build_object('pr_state','MERGED','merge_sha',repeat('c',40),'pending_criteria',jsonb_build_array('验收')))`);
    const next = await task({payload:{repo:'cecelia'}});
    return { ...peer, next };
  }

  it('迟结算的旧运行逐条查证后释放项目与通用池', async () => {
    const peer = await setup();
    expect((await select())?.id).toBe(peer.next);
    expect(await countAutoDispatchInProgress()).toBe(0);
    const first = await settle(peer);
    await peer.db.query(`UPDATE task_runs SET notion_id=gen_random_uuid()::text,
      notion_digest='synced',notion_synced_at=now() WHERE run_id=$1`, [first]);
    await settle(peer, 1);
    const selected = await select([]);
    expect.soft(selected?.id).toBe(peer.next);
    expect(await countAutoDispatchInProgress()).toBe(0);
    const { claimDispatchCandidate } = await import('../../lib/project-dispatch.js');
    expect((await claimDispatchCandidate(peer.db, selected, 'runner')).rows[0]?.id).toBe(peer.next);
  });

  it.each([
    ['缺少合并回执', "UPDATE tasks SET result=result-'ship_terminal' WHERE status='in_progress'"],
    ['合并候选不符', "UPDATE tasks SET result=jsonb_set(result,'{ship_terminal,head_sha}',to_jsonb(repeat('a',40))) WHERE status='in_progress'"],
    ['当前退出未确认', "UPDATE task_runs SET result='{}' WHERE status='running'"],
    ['缺少旧结算事件', "DELETE FROM task_events WHERE payload->>'run_id'=$1"],
    ['重写同一回执', "UPDATE task_events SET payload=payload WHERE payload->>'run_id'=$1"],
    ['重复结算事件', `INSERT INTO task_events(task_id,event_type,payload,created_at)
      SELECT task_id,event_type,payload,created_at FROM task_events WHERE payload->>'run_id'=$1`],
    ['旧运行未结束', "UPDATE task_runs SET status='running',ended_at=NULL WHERE run_id=$1"],
    ['旧运行有回调', "INSERT INTO callback_queue(task_id,run_id) SELECT task_id,run_id FROM task_runs WHERE run_id=$1"],
    ['租约未释放', "INSERT INTO task_leases(task_id,lease_until) SELECT id,now()+interval '1 hour' FROM tasks WHERE status='in_progress'"],
    ['历史账号不同', null],
  ])('迟结算遇到%s仍占两处位置', async (_, sql) => {
    const peer = await setup();
    const old = await settle(peer, 0, sql ? 'team6' : 'team5');
    await settle(peer, 1);
    if (sql) expect((await peer.db.query(sql, sql.includes('$1') ? [old] : [])).rowCount).toBe(1);
    expect(await select()).toBeNull();
    expect(await countAutoDispatchInProgress()).toBe(1);
  });

  it('迟结算事件有未提交写入时保留两处位置', async () => {
    const peer = await setup();
    const old = await settle(peer);
    const writer = await peer.db.connect();
    try {
      await writer.query('BEGIN');
      await writer.query("UPDATE task_events SET payload='{}' WHERE payload->>'run_id'=$1", [old]);
      expect(await select()).toBeNull();
      expect(await countAutoDispatchInProgress()).toBe(1);
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }
    expect((await select([]))?.id).toBe(peer.next);
  });

  it('迟结算查证中另一连接追加已结算运行时保留通用池位置', async () => {
    const peer = await setup();
    await settle(peer);
    const query = pool.query.getMockImplementation();
    pool.query.mockImplementationOnce(async (...args) => {
      const snapshot = await query(...args);
      await settle(peer, 1);
      return snapshot;
    });
    expect(await countAutoDispatchInProgress()).toBe(1);
    expect(await countAutoDispatchInProgress()).toBe(0);
  });
}
