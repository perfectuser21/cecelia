import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTempMigratedDb } from '../helpers/temp-migrated-db.js';
import { createMcpEventService, isReadableTaskResult } from '../../lib/mcp-events.js';

const enabled = process.env.CI === 'true' && process.env.POSTGRES_INTEGRATION === '1';
let fixture;
let ids;

beforeAll(async () => {
  if (!enabled) return;
  fixture = await createTempMigratedDb('mcpevents');
  const area = (await fixture.pool.query("INSERT INTO areas(name) VALUES('events') RETURNING id")).rows[0].id;
  const project = (await fixture.pool.query("INSERT INTO projects(name,area_id) VALUES('events',$1) RETURNING id", [area])).rows[0].id;
  const task = (await fixture.pool.query("INSERT INTO tasks(title,task_type,status,project_id,area_id,result) VALUES('events','research','in_progress',$1,$2,'{}') RETURNING id", [project, area])).rows[0].id;
  ids = { area, project, task };
}, 180_000);

afterAll(async () => { if (fixture) await fixture.drop(); }, 30_000);

describe.runIf(enabled)('MCP Events real PostgreSQL lifecycle', { concurrent: false }, () => {
  it('queues one readable and one completed result event for the same subscribed task', async () => {
    const task = (await fixture.pool.query(`INSERT INTO tasks(title,task_type,status,project_id,area_id,result)
      VALUES('two-stage-result','research','in_progress',$1,$2,'{}') RETURNING id`, [ids.project, ids.area])).rows[0].id;
    const subscription = 'sub_' + 'c'.repeat(40);
    await fixture.pool.query(`INSERT INTO mcp_event_subscriptions(id,owner_principal,area_id,project_id,task_id,event_name,arguments,url,encrypted_secret,expires_at,verified_at)
      VALUES($1,'local-test',$2,$3,$4,'task.result_ready',$5,'http://127.0.0.1/never-called','sealed',NOW()+INTERVAL '1 day',NOW())`,
    [subscription, ids.area, ids.project, task, { project_id: ids.project, task_id: task }]);

    const readSnapshot = async (resultState) => (await fixture.pool.query(`SELECT e.id AS event_id,e.data->>'result_state' AS result_state,
        count(d.*) FILTER (WHERE d.status='pending')::int AS delivery_count
      FROM mcp_events e LEFT JOIN mcp_event_delivery_attempts d
        ON d.event_id=e.id AND d.subscription_id=$2
      WHERE e.task_id=$1 AND e.event_name='task.result_ready' AND e.data->>'result_state'=$3
      GROUP BY e.id,e.data->>'result_state'`, [task, subscription, resultState])).rows[0];

    await fixture.pool.query("UPDATE tasks SET result=jsonb_build_object('summary','ready') WHERE id=$1", [task]);
    const readable = await readSnapshot('readable');
    await fixture.pool.query("UPDATE tasks SET status='in_progress',result=jsonb_build_object('summary','ready') WHERE id=$1", [task]);
    expect(await readSnapshot('readable')).toEqual(readable);

    await fixture.pool.query("UPDATE tasks SET status='completed' WHERE id=$1", [task]);
    const completed = await readSnapshot('completed');
    await fixture.pool.query("UPDATE tasks SET status='completed',result=jsonb_build_object('summary','ready') WHERE id=$1", [task]);

    expect([readable, completed]).toEqual([
      { event_id: expect.stringMatching(/^evt_[0-9a-f]{40}$/), result_state: 'readable', delivery_count: 1 },
      { event_id: expect.stringMatching(/^evt_[0-9a-f]{40}$/), result_state: 'completed', delivery_count: 1 },
    ]);
    expect(completed.event_id).not.toBe(readable.event_id);
    expect(await readSnapshot('completed')).toEqual(completed);
    expect((await fixture.pool.query("SELECT count(*)::int n FROM mcp_events WHERE task_id=$1 AND event_name='task.result_ready'", [task])).rows[0].n).toBe(2);
  });

  it('task result and real pending action writes create readable and decision events idempotently', async () => {
    await fixture.pool.query("UPDATE tasks SET result=jsonb_build_object('common_runner',jsonb_build_object('run_id','run-1')) WHERE id=$1", [ids.task]);
    expect((await fixture.pool.query("SELECT count(*)::int n FROM mcp_events WHERE task_id=$1 AND event_name='task.result_ready'", [ids.task])).rows[0].n).toBe(0);
    await fixture.pool.query("UPDATE tasks SET result=result || jsonb_build_object('summary','ready') WHERE id=$1", [ids.task]);
    expect((await fixture.pool.query("SELECT data->>'result_state' state FROM mcp_events WHERE task_id=$1 AND event_name='task.result_ready'", [ids.task])).rows).toEqual([{ state: 'readable' }]);
    await fixture.pool.query("INSERT INTO pending_actions(action_type,params,status) VALUES('owner_decision',jsonb_build_object('task_id',$1::text),'pending_approval')", [ids.task]);
    expect((await fixture.pool.query("SELECT count(*)::int n FROM mcp_events WHERE task_id=$1 AND event_name='task.decision_required'", [ids.task])).rows[0].n).toBe(1);
    await fixture.pool.query('UPDATE tasks SET result=result WHERE id=$1', [ids.task]);
    expect((await fixture.pool.query("SELECT count(*)::int n FROM mcp_events WHERE task_id=$1 AND event_name='task.result_ready'", [ids.task])).rows[0].n).toBe(1);
  });

  it('keeps the JavaScript and PostgreSQL readable-result predicates equivalent', async () => {
    const cases = [
      ['in_progress', {}],
      ['in_progress', { common_runner: { run_id: 'run-1' } }],
      ['in_progress', { pending_resume: { status: 'queued' } }],
      ['in_progress', { summary: 'ready' }],
      ['in_progress', { handoff: { verdict: 'PASS' } }],
      ['in_progress', { ship_candidate: { head_sha: 'a'.repeat(40) } }],
      ['completed', {}],
    ];
    for (const [status, result] of cases) {
      const sql = (await fixture.pool.query('SELECT task_result_is_readable($1,$2::jsonb) AS ready', [status, result])).rows[0].ready;
      expect(sql).toBe(isReadableTaskResult({ status, result }));
    }
  });

  it('one atomic lease owns a delivery and failures stop after five attempts', async () => {
    const secret = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
    await fixture.pool.query(`INSERT INTO mcp_event_subscriptions(id,owner_principal,area_id,project_id,event_name,arguments,url,encrypted_secret,expires_at,verified_at)
      VALUES('sub_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','owner',$1,$2,'task.blocked',$3,'https://events.example/cb','sealed',NOW()+INTERVAL '1 day',NOW())`, [ids.area, ids.project, { project_id: ids.project }]);
    const service = createMcpEventService({ pool: fixture.pool, decryptSecret: () => secret, deliver: async () => ({ accepted: false, status: 302 }) });
    const { eventId } = await service.recordEvent({ name: 'task.blocked', project_id: ids.project, task_id: ids.task,
      data: { project_id: ids.project, task_id: ids.task, reason_code: 'test' }, source_revision: 'pg-test' });
    const pair = ['sub_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', eventId];
    const first = await Promise.all([service.deliverPending(...pair), service.deliverPending(...pair)]);
    expect(first.filter(x => x.http_status === 302)).toHaveLength(1);
    for (let i = 1; i < 5; i++) { await fixture.pool.query('UPDATE mcp_event_delivery_attempts SET next_attempt_at=NOW() WHERE subscription_id=$1 AND event_id=$2', pair); await service.deliverPending(...pair); }
    expect((await fixture.pool.query('SELECT status,attempt_count FROM mcp_event_delivery_attempts WHERE subscription_id=$1 AND event_id=$2', pair)).rows[0]).toEqual({ status: 'failed', attempt_count: 5 });
  });

  it('reclaims an expired delivering lease through deliverEvent', async () => {
    const eventId = 'evt_' + 'b'.repeat(40);
    await fixture.pool.query(`INSERT INTO mcp_events(id,event_name,project_id,task_id,data,source_revision)
      VALUES($1,'task.blocked',$2,$3,$4,'expired-lease-test')`, [eventId, ids.project, ids.task,
      { project_id: ids.project, task_id: ids.task, reason_code: 'test' }]);
    await fixture.pool.query(`INSERT INTO mcp_event_delivery_attempts(subscription_id,event_id,status,lease_until,next_attempt_at)
      VALUES('sub_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',$1,'delivering',NOW()-INTERVAL '1 second',NOW()-INTERVAL '1 second')`, [eventId]);
    const secret = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
    const service = createMcpEventService({ pool: fixture.pool, decryptSecret: () => secret,
      deliver: async () => ({ accepted: true, status: 204 }) });
    await service.deliverEvent(eventId);
    expect((await fixture.pool.query(`SELECT status,attempt_count FROM mcp_event_delivery_attempts
      WHERE subscription_id='sub_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' AND event_id=$1`, [eventId])).rows[0])
      .toEqual({ status: 'accepted', attempt_count: 1 });
  });
});
