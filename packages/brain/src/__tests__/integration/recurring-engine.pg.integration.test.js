/**
 * 定时引擎复活（任务 3d0db274）—— 真 PostgreSQL 验证。
 *
 * 假库单测（recurring-engine.test.js）验的是分支逻辑；这里验 SQL 本身：CAS 占位、next_run_at 文本回写比较、
 * payload jsonb 过滤、skip_streak 列（迁移 489）、过期取消 SQL、真 createTask 建单后回写 assigned_to/due_at。
 * 建临时库 → 跑全量 migrate.js → 用完即删，照 owner-decision-approval.pg.integration.test.js。只连临时库。
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { checkOwnerGroups, checkLatestDispatch } from './recurring-board-assertions.js';
import express from 'express';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DB_DEFAULTS } from '../../db-config.js';

const holder = vi.hoisted(() => ({ pool: null, model: vi.fn() }));
vi.mock('../../llm-caller.js', () => ({ callLLM: holder.model, callLLMStream: holder.model }));
vi.mock('../../openai-client.js', () => ({ generateEmbedding: holder.model }));
vi.mock('../../quarantine-active-signal.js', () => ({ hasActiveSignal: async () => ({ active: false }) }));
vi.mock('child_process', async original => ({
  ...await original(),
  execFile: (cmd, args, opts, done) => done(null, { stdout: '' }),
}));
vi.mock('../../db.js', () => ({
  default: {
    query: (...a) => holder.pool.query(...a),
    connect: (...a) => holder.pool.connect(...a),
  },
}));
vi.mock('../../alerting.js', () => ({ raise: vi.fn().mockResolvedValue(undefined) }));

const { Pool } = pg;
const BRAIN_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

let adminPool;
let pool;
let databaseName;
let runRecurringTasksJob;
let recurringRouter;

const quoteIdentifier = (v) => {
  if (!/^recurring_it_[a-z0-9_]+$/.test(v)) throw new Error('unsafe database name');
  return `"${v}"`;
};

const getTpl = async (id) => (await pool.query(
  'SELECT *, next_run_at::text AS nr_text FROM recurring_tasks WHERE id = $1', [id],
)).rows[0];
const instancesOf = async (id) => (await pool.query(
  `SELECT id, status, assigned_to, to_char(due_at, 'YYYY-MM-DD HH24:MI:SS') AS due_text, payload, trigger_source, blocked_reason
     FROM tasks WHERE payload->>'recurring_task_id' = $1 ORDER BY created_at`, [id],
)).rows;

async function mkTemplate({ cron = '0 22 * * *', nextRunAt = null, template = {} } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO recurring_tasks (title, task_type, cron_expression, recurrence_type, is_active, next_run_at, template)
     VALUES ($1, 'research', $2, 'cron', true, $3, $4::jsonb) RETURNING id`,
    [`recurring-it-${randomUUID().slice(0, 8)}`, cron, nextRunAt, JSON.stringify({ task_type: 'research', ...template })],
  );
  return rows[0].id;
}

beforeAll(async () => {
  databaseName = `recurring_it_${process.pid}_${randomUUID().replaceAll('-', '')}`;
  adminPool = new Pool({ ...DB_DEFAULTS, database: 'postgres', max: 1 });
  await adminPool.query(`CREATE DATABASE ${quoteIdentifier(databaseName)}`);
  execFileSync(process.execPath, ['src/migrate.js'], {
    cwd: BRAIN_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DB_HOST: DB_DEFAULTS.host,
      DB_PORT: String(DB_DEFAULTS.port),
      DB_USER: DB_DEFAULTS.user,
      DB_PASSWORD: DB_DEFAULTS.password,
      DB_NAME: databaseName,
    },
    stdio: 'pipe',
  });
  pool = new Pool({ ...DB_DEFAULTS, database: databaseName, max: 6 });
  holder.pool = pool;
  ({ runRecurringTasksJob } = await import('../../recurring.js'));
  recurringRouter = (await import('../../routes/recurring.js')).default;
}, 180_000);

afterAll(async () => {
  if (pool) await pool.end();
  if (adminPool && databaseName) {
    await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(databaseName)}`);
  }
  if (adminPool) await adminPool.end();
}, 30_000);

describe('recurring 引擎（真库）', { concurrent: false }, () => {
  it('定时实例按时间槽和派发、执行回执验收，过期、重试与缺证不能报绿', async () => {
    const { syncRecurringLedger } = await import('../../ops-alarm-ledger.js');
    const { buildAlarmsPayload } = await import('../../routes/agent-ops.js');
    const NOW = Date.parse('2026-10-04T01:00:00Z');
    const iso = secAgo => new Date(NOW - secAgo * 1000).toISOString();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [plan] } = await client.query(
        `INSERT INTO recurring_tasks (title, task_type, cron_expression, is_active, last_run_at, last_run_status)
         VALUES ('每日建议', 'dev', '0 9 * * *', TRUE, $1, 'created') RETURNING id`, [iso(120)]);
      const create = async (slot) => (await client.query(
        `INSERT INTO tasks (title, status, trigger_source, payload)
         VALUES ('建议', 'queued', 'recurring', $1) RETURNING id`,
        [{ recurring_task_id: plan.id, recurring_slot: slot }])).rows[0].id;
      const read = async () => {
        await syncRecurringLedger(client, new Date(NOW));
        return (await client.query(`SELECT * FROM ops_schedule_entries WHERE label='每日建议'`)).rows[0];
      };
      const id = await create(iso(120));
      const dispatch = () => client.query(
        `INSERT INTO dispatch_events(task_id, event_type) VALUES ($1, 'dispatched')`, [id]);
      const status = value => client.query('UPDATE tasks SET status=$2 WHERE id=$1', [id, value]);
      await read();
      await client.query(`UPDATE ops_schedule_entries SET last_success_at=$1 WHERE label='每日建议'`, [iso(120)]);
      expect(await read()).toMatchObject({ last_state: 'queued', last_success_at: null, last_run_at: null });
      expect((await buildAlarmsPayload(client)).alarms.find(a => a.name === '每日建议')).toMatchObject({
        last_state: 'queued', last_success_at: null,
      });
      await status('in_progress');
      await dispatch();
      expect(await read()).toMatchObject({ last_state: 'dispatched', last_success_at: null });
      await client.query(`INSERT INTO task_runs(task_id, run_id, started_at) VALUES ($1,'first',$2)`, [id, iso(110)]);
      expect(await read()).toMatchObject({ last_state: 'running', last_run_at: new Date(iso(110)), last_success_at: null });
      await client.query(`UPDATE task_runs SET status='failed', ended_at=$1 WHERE run_id='first'`, [iso(100)]);
      await status('queued');
      expect(await read()).toMatchObject({ last_state: 'requeued', last_success_at: null });
      await client.query(`INSERT INTO task_runs(task_id, run_id, started_at, ended_at, status)
        VALUES ($1, 'second', $2, $3, 'success')`, [id, iso(90), iso(80)]);
      await status('completed');
      expect(await read()).toMatchObject({ last_state: 'unconfirmed', last_success_at: null });
      await dispatch();
      expect(await read()).toMatchObject({ last_state: 'accepted', last_status: '正常', last_success_at: new Date(iso(80)) });
      await client.query(`UPDATE task_runs SET context='{"source":"script"}' WHERE run_id='second'`);
      expect(await read()).toMatchObject({ last_state: 'unconfirmed', last_success_at: null });
      await client.query(`UPDATE task_runs SET result='{"business_receipt":{"status":"failed"}}' WHERE run_id='second'`);
      expect(await read()).toMatchObject({ last_state: 'failed', last_success_at: null });
      await client.query(`UPDATE task_runs SET result='{}' WHERE run_id='second'`);
      const { checkAlarmReceipts } = await import('../helpers/alarm-receipts.js');
      await checkAlarmReceipts(client, id, read, buildAlarmsPayload);
      const legacy = run_id => client.query('UPDATE tasks SET result=$1 WHERE id=$2',
        [{ script: { run_id, stdout: '{"status":"completed"}' } }, id]);
      await legacy('first');
      expect(await read()).toMatchObject({ last_state: 'unconfirmed', last_success_at: null });
      await legacy('second');
      expect(await read()).toMatchObject({ last_state: 'accepted', last_success_at: new Date(iso(80)) });
      await client.query('UPDATE recurring_tasks SET last_run_at=$1 WHERE id=$2', [iso(60), plan.id]);
      expect(await read()).toMatchObject({ last_state: 'created', last_status: '无记录', last_success_at: new Date(iso(80)) });
      const expired = await create(iso(60));
      await client.query(`UPDATE tasks SET status='cancelled', blocked_reason='unclaimed_expired' WHERE id=$1`, [expired]);
      await read();
      expect((await buildAlarmsPayload(client)).alarms.find(a => a.name === '每日建议').last_status).toBe('未认领过期');
      expect(await read()).toMatchObject({ last_state: 'expired', last_status: '失败', last_success_at: new Date(iso(80)) });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('迁移 489：skip_streak 列存在且默认 0', async () => {
    const id = await mkTemplate();
    expect((await getTpl(id)).skip_streak).toBe(0);
    await pool.query('UPDATE recurring_tasks SET is_active = false WHERE id = $1', [id]);
  });

  it.each([
    ['cecd1e6d-c214-46ed-895e-8a551d9ed4f8', '电商部', '电商主管', false],
    ['aa9fa2a8-69f8-4ee6-9caa-1d6659221246', '部门经营', '经营主管', true],
  ])('脚本实例 %s 保留原角色和脚本，另存计划责任及关联', async (id, dept, agent, withPlanColumn) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (withPlanColumn) {
        await client.query(`
          CREATE TEMP TABLE tasks (LIKE public.tasks INCLUDING DEFAULTS, recurring_task_id uuid) ON COMMIT DROP;
          CREATE TEMP TABLE work_routing_receipts (LIKE public.work_routing_receipts INCLUDING DEFAULTS) ON COMMIT DROP;
        `);
      }
      const payload = { host: 'xian-m4', cmd: 'echo fixture', timeout_sec: 30 };
      await client.query(
        `INSERT INTO recurring_tasks (id, title, task_type, cron_expression, recurrence_type, is_active, next_run_at, template)
         VALUES ($1, '运营推广', 'script_run', '0 22 * * *', 'cron', true, '2026-09-29T14:00:00Z', $2)`,
        [id, { task_type: 'script_run', payload }],
      );
      await runRecurringTasksJob(client, { now: new Date('2026-09-29T14:00:10Z') });
      const { rows } = await client.query("SELECT * FROM tasks WHERE payload->>'recurring_task_id' = $1", [id]);
      expect(rows).toMatchObject([{
        dept, owner_role: 'cmo', task_type: 'script_run', status: 'queued',
        payload: { ...payload, recurring_task_id: id, recurring_owner: { dept, agent } },
      }]);
      if (withPlanColumn) expect(rows[0].recurring_task_id).toBe(id);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('首次启用只写基线；到点后并发两次调用只建 1 张，字段透传落库', async () => {
    const raiseFn = vi.fn().mockResolvedValue(undefined);
    const id = await mkTemplate({ template: { assigned_to: 'alex', due_offset_minutes: 90, expires_after_minutes: 120, dept: 'ops' } });

    // 北京 22:00:10（UTC 14:00:10）首次启用：不建单，基线落次日 22:00
    await runRecurringTasksJob(pool, { now: new Date('2026-09-29T14:00:10Z'), raiseFn });
    expect(await instancesOf(id)).toHaveLength(0);
    expect(new Date((await getTpl(id)).next_run_at).toISOString()).toBe('2026-09-30T14:00:00.000Z');

    // 次日北京 22:00:20：并发两次，只建 1 张
    const now = new Date('2026-09-30T14:00:20Z');
    await Promise.all([runRecurringTasksJob(pool, { now, raiseFn }), runRecurringTasksJob(pool, { now, raiseFn })]);
    const inst = await instancesOf(id);
    expect(inst).toHaveLength(1);
    expect(inst[0]).toMatchObject({ status: 'queued', assigned_to: 'alex', trigger_source: 'recurring', due_text: '2026-09-30 15:30:00' });
    expect(inst[0].payload).toMatchObject({ recurring_task_id: id, recurring_slot: '2026-09-30T14:00:00.000Z', expires_at: '2026-09-30T16:00:00.000Z' });

    const tpl = await getTpl(id);
    expect(tpl.last_run_status).toBe('created');
    expect(tpl.skip_streak).toBe(0);
    expect(new Date(tpl.last_run_at).toISOString()).toBe('2026-09-30T14:00:00.000Z');
    expect(new Date(tpl.next_run_at).toISOString()).toBe('2026-10-01T14:00:00.000Z');
  });

  it('上一张还在 queued → 下个时间点跳过叠单，skip_streak=1；过期后被取消(unclaimed_expired)', async () => {
    const raiseFn = vi.fn().mockResolvedValue(undefined);
    const id = await mkTemplate({ nextRunAt: '2026-10-01T14:00:00Z', template: { expires_after_minutes: 60 } });
    await runRecurringTasksJob(pool, { now: new Date('2026-10-01T14:00:05Z'), raiseFn });
    expect(await instancesOf(id)).toHaveLength(1);

    await runRecurringTasksJob(pool, { now: new Date('2026-10-02T14:00:05Z'), raiseFn });
    expect(await instancesOf(id)).toHaveLength(1);
    const tpl = await getTpl(id);
    expect(tpl.last_run_status).toBe('skipped_overlap');
    expect(tpl.skip_streak).toBe(1);

    // 第一张的 expires_at = 10-01 15:00Z，早已过期 → 取消
    const inst = await instancesOf(id);
    expect(inst[0].status).toBe('cancelled');
    expect(inst[0].blocked_reason).toBe('unclaimed_expired');
    expect(raiseFn).toHaveBeenCalledWith('P2', 'recurring_instance_expired', expect.any(String));
  });

  it('同模板每天的实例先后过期都能取消（tasks 有 title+cancelled 唯一索引，实例标题必须带时间点）', async () => {
    const raiseFn = vi.fn().mockResolvedValue(undefined);
    const id = await mkTemplate({ nextRunAt: '2026-11-01T14:00:00Z', template: { expires_after_minutes: 30 } });
    for (const day of ['01', '02', '03', '04']) {
      await runRecurringTasksJob(pool, { now: new Date(`2026-11-${day}T14:00:05Z`), raiseFn });
    }
    const inst = await instancesOf(id);
    expect(inst).toHaveLength(2);
    expect(inst.map((x) => x.status)).toEqual(['cancelled', 'cancelled']);
    expect(inst.every((x) => x.blocked_reason === 'unclaimed_expired')).toBe(true);
  });

  it('迟到超窗：missed，不建单，推进 next_run_at', async () => {
    const raiseFn = vi.fn().mockResolvedValue(undefined);
    const id = await mkTemplate({ nextRunAt: '2026-10-03T14:00:00Z' });
    await runRecurringTasksJob(pool, { now: new Date('2026-10-03T15:00:00Z'), raiseFn });
    expect(await instancesOf(id)).toHaveLength(0);
    const tpl = await getTpl(id);
    expect(tpl.last_run_status).toBe('missed');
    expect(new Date(tpl.next_run_at).toISOString()).toBe('2026-10-04T14:00:00.000Z');
  });

  it('路由 PATCH 重新启用（真 SQL）：next_run_at 重建为现在之后的下一个时间点，不补跑；POST/GET 收发 template', async () => {
    const app = express();
    app.use(express.json());
    app.use('/r', recurringRouter);

    const created = await request(app).post('/r').send({
      title: `recurring-it-route-${randomUUID().slice(0, 8)}`, cron_expression: '0 22 * * *', is_active: false,
      template: { task_type: 'research', assigned_to: 'alex' },
    });
    expect(created.status).toBe(201);
    expect(created.body.task_type).toBe('research');
    const id = created.body.id;
    // 模拟停用前的陈旧 next_run_at（5 月停摆时留下的）
    await pool.query(`UPDATE recurring_tasks SET next_run_at = '2026-04-27T16:00:00Z' WHERE id = $1`, [id]);

    const before = Date.now();
    const patched = await request(app).patch(`/r/${id}`).send({ is_active: true });
    expect(patched.status).toBe(200);
    expect(patched.body).not.toHaveProperty('_old_is_active');
    const next = new Date((await getTpl(id)).next_run_at).getTime();
    expect(next).toBeGreaterThan(before);
    expect(next - before).toBeLessThanOrEqual(24 * 3600 * 1000);
    expect(await instancesOf(id)).toHaveLength(0);

    const list = await request(app).get('/r');
    const row = list.body.find((r) => r.id === id);
    expect(row.template).toMatchObject({ assigned_to: 'alex' });
    expect(row.skip_streak).toBe(0);
    await pool.query('UPDATE recurring_tasks SET is_active = false WHERE id = $1', [id]);
  });

  it('next_run_at 带微秒（旧数据 NOW() 写入）也能 CAS 抢到，不会永远卡住', async () => {
    const raiseFn = vi.fn().mockResolvedValue(undefined);
    const id = await mkTemplate({ cron: '* * * * *' });
    await pool.query(`UPDATE recurring_tasks SET next_run_at = '2026-10-05T14:00:00.123456Z' WHERE id = $1`, [id]);
    await runRecurringTasksJob(pool, { now: new Date('2026-10-05T14:00:30Z'), raiseFn });
    expect(await instancesOf(id)).toHaveLength(1);
  });

  it('同名计划只按七个登记 ID 认主管，共享工作流的组织不能代替逐单认领', async () => {
    const db = await pool.connect();
    holder.pool = db;
    const app = express();
    app.use('/r', recurringRouter);
    const commerce = [
      'cecd1e6d-c214-46ed-895e-8a551d9ed4f8', '73fa9228-48f8-4a6b-8997-42b0e7eeabd0',
      'd7fbe362-1b47-4975-8e7c-cdd0a29f4396', '7ca1170f-3a08-4207-bd97-636de9e4b36b',
      '41f5542b-df35-4741-8646-1d0091d5e3ae',
    ];
    const operations = ['cfab0102-3a1b-4d12-ae82-4198dcb93baa', 'aa9fa2a8-69f8-4ee6-9caa-1d6659221246'];
    const unknown = '0caafa3a-ce05-4bfb-8e42-09bb0df84a8c';
    const area = randomUUID(), department = randomUUID(), workflow = randomUUID();
    const agent = 'recurring.commerce.head';
    try {
      await db.query(`
        BEGIN;
        CREATE TEMP TABLE tasks (LIKE public.tasks INCLUDING DEFAULTS);
        CREATE TEMP TABLE recurring_tasks (LIKE public.recurring_tasks INCLUDING DEFAULTS);
      `);
      await db.query(`INSERT INTO recurring_tasks(id,title,cron_expression,is_active,task_type,template)
        SELECT id,'电商主管','1 * * * *',true,'script_run',$2::jsonb FROM unnest($1::uuid[]) AS id`,
      [[...commerce, ...operations, unknown], { payload: { workflow_id: workflow } }]);
      await db.query("INSERT INTO areas(id,name) VALUES ($1,'电商业务')", [area]);
      await db.query(`INSERT INTO org_units(id,unit_type,name,area_id,leader)
        VALUES ($1,'department','部门新名称',$2,$3)`, [department, area, agent]);
      await db.query(`INSERT INTO org_unit_members(org_unit_id,member_type,member_ref)
        VALUES ($1,'agent',$2)`, [department, agent]);
      await db.query(`WITH stream AS (
          INSERT INTO value_streams(name,area_id) VALUES ('归属验证',$1) RETURNING id
        ), cap AS (
          INSERT INTO capabilities(name,parent_journey_id,capability_code)
          SELECT '共享能力',id,'test_recurring_shared' FROM stream RETURNING id
        )
        INSERT INTO workflows(id,capability_id,key,name,channel)
        SELECT $2,id,'test_recurring_shared','共享流程','douyin' FROM cap`, [area, workflow]);
      const { rows } = await db.query(`INSERT INTO tasks(title,task_type,owner_role,payload)
        SELECT '电商主管','workflow_dispatch','cmo',$1::jsonb FROM generate_series(1,77) RETURNING id`, [{
        workflow_key: 'test_recurring_shared', workflow_definition: { workflow_id: workflow },
        recurring_task_id: commerce[0], recurring_owner: { dept: '电商部', agent: '电商主管' },
        workflow_input: { cmd: 'secret' },
      }]);
      const { body } = await request(app).get('/r/recent').expect(200);
      expect(JSON.stringify(body)).not.toContain('secret');
      const plans = new Map(body.plans.map(plan => [plan.id, plan]));
      expect(plans.size).toBe(8);
      for (const id of commerce) {
        expect(plans.get(id)).toMatchObject({
          owner: { dept: '电商部', agent: '电商主管' },
          workflow_id: workflow, organization: { source: 'inherited', effective_area: { id: area } },
          ownership: { decision: 'bb35d610', department_id: department, department_name: '部门新名称',
            area_id: area, agent_id: agent, gaps: [] },
        });
      }
      for (const id of operations) {
        expect(plans.get(id)).toMatchObject({
          owner: { dept: '部门经营', agent: '经营主管' },
          ownership: { decision: 'bb35d610', department_id: null, agent_id: 'recurring.operations.head',
            gaps: expect.arrayContaining([expect.any(String)]) },
        });
      }
      const unclaimed = { owner: null, ownership: { decision: null, agent_id: null, department_id: null,
        gaps: expect.arrayContaining([expect.any(String)]) } };
      expect(plans.get(unknown)).toMatchObject({ ...unclaimed, workflow_id: workflow });
      expect(body.workflow_dispatches.map(row => row.id).sort()).toEqual(rows.map(row => row.id).sort());
      for (const dispatch of body.workflow_dispatches) {
        expect(dispatch).toMatchObject({
          ...unclaimed, workflow_id: workflow, workflow_key: 'test_recurring_shared',
          organization: { source: 'inherited', effective_area: { id: area } },
        });
      }
      const { text } = await request(app).get('/r/board').expect(200);
      checkOwnerGroups(body, text, commerce, operations, unknown);
      expect(text).not.toContain('secret');
      for (const label of [agent, department, '待认领', unknown, rows[0].id, '电商业务']) {
        expect(text).toContain(label);
      }
      await db.query(`WITH duplicate AS (
          INSERT INTO org_units(unit_type,name,leader) VALUES ('department','另一部门',$1) RETURNING id
        )
        INSERT INTO org_unit_members(org_unit_id,member_type,member_ref) SELECT id,'agent',$1 FROM duplicate`, [agent]);
      await db.query("UPDATE tasks SET payload=payload-'workflow_definition' WHERE id=$1", [rows[0].id]);
      await db.query("UPDATE recurring_tasks SET template='{}' WHERE id=ANY($1)", [commerce.slice(0, 2)]);
      const ambiguous = await request(app).get('/r/recent').expect(200);
      const conflicts = ambiguous.body.owner_groups.find(group => group.agent_id === agent);
      expect(conflicts.gaps.find(g => g.reason.includes('多个')).plan_ids).toHaveLength(5);
      expect(conflicts.gaps.find(g => g.reason.includes('工作流')).plan_ids.sort()).toEqual(commerce.slice(0, 2).sort());
      expect(ambiguous.body.plans.find(p => p.id === commerce[0]).ownership).toMatchObject({
        department_id: null, gaps: expect.arrayContaining([expect.any(String)]),
      });
      expect(ambiguous.body.workflow_dispatches.find(t => t.id === rows[0].id)).toMatchObject({
        ...unclaimed, workflow_id: null, workflow_key: null, organization: null,
      });
      await db.query("UPDATE org_unit_members SET member_type='human' WHERE member_ref=$1", [agent]);
      const changed = await request(app).get('/r/recent').expect(200);
      expect(changed.body.plans.find(p => p.id === commerce[0]).ownership).toMatchObject({
        agent_id: agent, department_id: null, gaps: expect.arrayContaining([expect.any(String)]),
      });
    } finally {
      await db.query('ROLLBACK');
      holder.pool = pool;
      db.release();
    }
  });

  it('按实际派发记次数，隔离重排、缺失、历史和快照，不把重试间隔计入执行', async () => {
    const db = await pool.connect();
    holder.pool = db;
    const app = express();
    app.use('/r', recurringRouter);
    try {
      await db.query(`
        BEGIN;
        SET LOCAL TIME ZONE 'Asia/Shanghai';
        CREATE TEMP TABLE tasks (LIKE public.tasks INCLUDING DEFAULTS);
        CREATE TEMP TABLE recurring_tasks (LIKE public.recurring_tasks INCLUDING DEFAULTS);
        CREATE TEMP TABLE dispatch_events (LIKE public.dispatch_events INCLUDING DEFAULTS);
        CREATE TEMP TABLE task_runs (LIKE public.task_runs INCLUDING DEFAULTS);
        INSERT INTO recurring_tasks(id,title,cron_expression,is_active,task_type) VALUES
          ('cecd1e6d-c214-46ed-895e-8a551d9ed4f8','A','1 * * * *',true,'script_run'),
          (gen_random_uuid(),'B<ScRiPt type="text/plain">','1 * * * *',true,'script_run'),
          (gen_random_uuid(),'C','1 * * * *',false,'script_run');

        INSERT INTO tasks(title,trigger_source,status,owner_role,created_at,queued_at,payload)
        SELECT n::text, 'recurring', CASE WHEN n IN (9,11) THEN 'queued' ELSE 'completed' END,
          'cmo','2026-01-01'::timestamp + n*interval '1 day','2026-01-01 00:00:00',
          '{"recurring_task_id":"cecd1e6d-c214-46ed-895e-8a551d9ed4f8","recurring_slot":"2026-01-01T00:00:00.000Z","cmd":"secret"}'
        FROM generate_series(1,12) n;
        UPDATE tasks SET payload=payload || '{"recurring_owner":{"dept":"部门经营","agent":"经营主管","cmd":"secret"}}'
          WHERE title='12';
        INSERT INTO dispatch_events(task_id,event_type,created_at)
          SELECT id, 'dispatched', at + CASE WHEN title='11' THEN interval '1 minute' ELSE interval '0' END FROM tasks CROSS JOIN
            (VALUES ('2026-01-01 00:00:05Z'::timestamptz),('2026-01-01 00:01:00Z')) AS e(at)
          WHERE title IN ('11','12');
        INSERT INTO dispatch_events(task_id,event_type,reason)
          SELECT id,'failed_dispatch','secret' FROM tasks;
        INSERT INTO task_runs(task_id,run_id,status,context,started_at,ended_at)
          SELECT id,title||s,CASE WHEN title='11' THEN 'failed' ELSE s END,'{"host":"us-mac-m4","cmd":"secret"}',at,at+interval '2 seconds'
          FROM tasks CROSS JOIN (VALUES ('failed','2026-01-01 00:00:05Z'::timestamptz),
            ('success','2026-01-01 00:01:00Z')) AS r(s,at) WHERE title IN ('11','12');
      `);
      const { body: { plans } } = await request(app).get('/r/recent').expect(200);
      const { text } = await request(app).get('/r/board').expect('Content-Type', /html/).expect(200);
      expect(text).toContain('B&lt;ScRiPt type=&quot;text/plain&quot;&gt;');
      expect(text).not.toMatch(/<script\b/i);
      expect(text).not.toContain('secret');
      for (const label of ['电商主管', '建单快照', '按当前归属', '已重排', '记录缺失', '派发 2 次', 'us-mac-m4', plans[0].runs[0].id]) {
        expect(text).toContain(label);
      }
      expect(plans).toHaveLength(2);
      expect(plans[1]).toMatchObject({ owner: null, runs: [] });
      expect(plans[0].runs).toHaveLength(10);
      checkLatestDispatch(plans, text);
      const [success, queued, missing, pending] = plans[0].runs;
      expect(success).toMatchObject({ owner_source: 'snapshot', owner: { dept: '部门经营', agent: '经营主管' },
        role: 'cmo', slot: '2026-01-01T00:00:00.000Z', status: 'completed', queue_ms: 5000, execution_ms: 4000, dispatch_count: 2 });
      expect(success.attempts.map(e => e.machine)).toEqual(['us-mac-m4','us-mac-m4']);
      expect(queued).toMatchObject({ status: 'queued', requeued: true, owner_source: 'current',
        owner: { dept: '电商部', agent: '电商主管' }, dispatch_count: 2, execution_ms: null });
      expect(missing).toMatchObject({ status: 'unconfirmed', dispatch_count: 0, queue_ms: null, execution_ms: null });
      expect(pending).toMatchObject({ status: 'queued', requeued: false, dispatch_count: 0, execution_ms: null });
      expect(JSON.stringify(plans)).not.toContain('secret');
    } finally {
      await db.query('ROLLBACK');
      holder.pool = pool;
      db.release();
    }
  });
});

it('定时建单后瞬时失败可重排，连续失败第三次才隔离，全程不调用模型', async () => {
  const { handleTaskFailure } = await import('../../quarantine.js');
  const { processEvent, EVENT_TYPES } = await import('../../thalamus.js');
  const id = await mkTemplate({ nextRunAt: '2026-09-29T14:00:00Z', template: { dept: 'ops' } });
  await runRecurringTasksJob(pool, { now: new Date('2026-09-29T14:00:10Z') });
  const [task] = await instancesOf(id);
  expect(task.status).toBe('queued');
  const fail = () => pool.query("UPDATE tasks SET status='failed' WHERE id=$1", [task.id]);
  await fail();
  await handleTaskFailure(task.id, { skipCount: true });
  expect(await instancesOf(id)).toMatchObject([{ status: 'queued', payload: { transient_requeue_count: 1 } }]);
  for (let count = 1; count <= 3; count++) {
    await fail();
    const result = await handleTaskFailure(task.id);
    expect(result).toMatchObject({ failure_count: count, quarantined: count === 3 });
    if (!result.quarantined) {
      const decision = await processEvent({ type: EVENT_TYPES.TASK_FAILED, task_id: task.id, retry_count: count });
      expect(decision.actions).toEqual([{ type: 'retry_task', params: { task_id: task.id } }]);
    }
  }
  expect(await instancesOf(id)).toMatchObject([{ status: 'quarantined', payload: { failure_count: 3 } }]);
  const complex = await processEvent({ type: EVENT_TYPES.TASK_FAILED, task_id: task.id, complex_reason: true });
  expect(complex.actions).toEqual([]);
  expect(holder.model).not.toHaveBeenCalled();
});
