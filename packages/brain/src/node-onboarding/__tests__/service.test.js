import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { settleScriptRun } from '../../script-settlement.js';
import { prepareScriptDispatch, scriptRunIdFor } from '../../script-executor.js';
import { createTask } from '../../actions.js';
import { createOnboardingService } from '../service.js';
import { createActionsWriterTables } from '../../__tests__/fixtures/actions-writer-pg.js';
import { selectNextDispatchableTask } from '../../dispatch-helpers.js';
import { countAutoDispatchInProgress } from '../../lib/slot-ownership-count.js';
import { claimDispatchCandidate } from '../../lib/project-dispatch.js';

const store = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../../db.js', () => ({ default: store }));
vi.mock('../../executor.js', () => ({ getActiveProcesses: () => [] }));
vi.mock('../../drain.js', () => ({ getTaskLaunchIds: () => [] }));
vi.mock('../../slot-allocator.js', () => ({ shouldBypassBackpressure: () => false }));

const database = process.env.NODE_ONBOARDING_TEST_DB;
const suite = database ? describe : describe.skip;
suite('机器接入真实数据库闭环（隔离 schema）', () => {
  let admin, db, service, schema;
  const input = { name: 'new-node', address: '192.0.2.42', ssh_user: 'operator', ssh_port: 22,
    credential_ref: 'op://CS/node/private key', host_key_fingerprint: `SHA256:${'b'.repeat(43)}`,
    role: 'observer', region: 'HK' };
  const key = '64c5b5a5-6074-483b-a884-58d292cf200f';
  beforeAll(async () => {
    if (new URL(database).pathname !== '/cecelia_scratch' && !(process.env.CI === 'true' && new URL(database).pathname === '/cecelia_test')) throw new Error('本地集成验收只允许 cecelia_scratch；CI仅允许隔离cecelia_test');
    schema = `onboarding_${randomUUID().replaceAll('-', '')}`;
    admin = new pg.Pool({ connectionString: database });
    await admin.query(`CREATE SCHEMA ${schema}`);
    db = new pg.Pool({ connectionString: database, options: `-c search_path=${schema},public` });
    store.query.mockImplementation(db.query.bind(db));
    await createActionsWriterTables(db);
    await db.query(`ALTER TABLE tasks ADD COLUMN result jsonb, ADD COLUMN error_message text,
      ADD COLUMN created_at timestamptz DEFAULT now(), ADD COLUMN updated_at timestamptz DEFAULT now(),
      ADD COLUMN completed_at timestamptz, ADD COLUMN claimed_by text, ADD COLUMN claimed_at timestamptz,
      ADD COLUMN started_at timestamptz, ADD COLUMN queued_at timestamptz DEFAULT now(), ADD COLUMN metadata jsonb;
    ALTER TABLE initiative_runs ADD COLUMN phase text;
    CREATE TABLE callback_queue(task_id uuid, run_id text, processed_at timestamptz);
    CREATE TABLE capacity_reservations(task_id uuid, status text);
    CREATE TABLE kernel_controller_sessions(task_id uuid, status text);
    CREATE TABLE headed_task_takeovers(task_id uuid);
    CREATE TABLE workflows(id uuid, status text);
    CREATE TABLE task_dependencies(from_task_id uuid, to_task_id uuid, edge_type text);
    CREATE TABLE harness_gap_dependencies(source_task_id uuid, status text);
    CREATE TABLE task_runs(id uuid, task_id uuid, run_id text, context jsonb, result jsonb,
      notion_id text, notion_synced_at timestamptz, notion_digest text,
      status text, started_at timestamptz, ended_at timestamptz, error_message text, updated_at timestamptz);
    CREATE TABLE task_events(id uuid, task_id uuid, event_type text, payload jsonb, created_at timestamptz);
    CREATE TABLE task_leases(task_id uuid, source text, claimer text, claimed_at timestamptz,
      lease_until timestamptz, released_at timestamptz);
    CREATE TABLE device_locks(locked_by text, device_name text);
    CREATE TABLE system_registry (
      id uuid PRIMARY KEY, type text, name text, description text, status text, metadata jsonb,
      created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), UNIQUE(type,name)
    ); CREATE TABLE execution_nodes(machine_registry_id uuid PRIMARY KEY,current_version_id uuid)`);
    service = createOnboardingService({ pool: db });
  });
  beforeEach(async () => { await db.query('TRUNCATE tasks, system_registry, workflows, work_routing_receipts'); });
  afterAll(async () => {
    await db?.end();
    if (admin) { if (schema) await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); }
  });

  async function finish(view, patch = {}) {
    const report = {
      type: 'node_onboarding_receipt', id: view.id, mode: 'enroll', name: input.name,
      verified: true, service: { enabled: true, active: true }, health: {
        schema_version: 1, node_id: view.id, agent_version: '1', observed_at: new Date().toISOString(),
        boot_id: view.id, janitor: { mode: 'observe', policy: 'owned-cache-only' },
        sequence: 2, hostname: input.name, os: 'linux',
        resources: { memory_total_bytes: 8e9, memory_available_bytes: 4e9,
          cpu_load_1m: 0.2, cpu_cores: 4, disk_free_bytes: 10e9, disk_total_bytes: 40e9 },
        capabilities: { collector: true, janitor: true, execution: false },
      }, ...patch,
    };
    await db.query(`UPDATE tasks SET status='completed',completed_at=now(),result=$2 WHERE id=$1`,
      [view.task_id, JSON.stringify({ script: { exit_code: 0, stdout: JSON.stringify(report) } })]);
  }
  it('并发重复提交只创建一项脚本任务，并且验收前没有active设备', async () => {
    const [a, b] = await Promise.all([service.create(input, key), service.create(input, key)]);
    expect(a.id).toBe(b.id); expect(a.task_id).toBe(b.task_id);
    expect((await db.query('SELECT * FROM tasks')).rows).toHaveLength(1);
    expect((await db.query('SELECT * FROM system_registry')).rows).toHaveLength(0);
    const task = (await db.query('SELECT * FROM tasks')).rows[0];
    expect(task.task_type).toBe('script_run');
    expect(task.payload.host).toBe('us-mac-m4');
  });
  it('相同幂等键不能改变目标，不同键也不能并发接入同一地址', async () => {
    await service.create(input, key);
    await expect(service.create({ ...input, address: '192.0.2.43' }, key)).rejects.toMatchObject({ status: 409 });
    await expect(service.create({ ...input, name: 'other-node' }, randomUUID())).rejects.toMatchObject({ status: 409 });
  });
  it('只有真实连续采样回执才登记设备，并保留未启用执行能力', async () => {
    const v = await service.create(input, key);
    await finish(v);
    expect((await service.get(v.id)).status).toBe('completed');
    const row = (await db.query('SELECT * FROM system_registry')).rows[0];
    expect(row).toMatchObject({ id: v.id, name: input.name, type: 'machine', status: 'active' });
    expect(row.metadata.executors).toEqual([]);
    expect(row.metadata.node_health.node_id).toBe(v.id);
    await service.get(v.id);
    expect((await db.query('SELECT * FROM system_registry')).rows).toHaveLength(1);
  });
  it('同一Web登记入口在Linux worker观测成功后自动登记执行验收子任务，监控不冒充可执行',async()=>{
    const v=await service.create({...input,role:'worker'},key);await finish(v);await service.reconcile();
    const current=await service.get(v.id);expect(current).toMatchObject({status:'in_progress',automatic:true,stage:'execution_probe',capabilities:{execution:false}});
    const tasks=(await db.query("SELECT * FROM tasks WHERE payload ? 'linux_onboarding'")).rows;expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({status:'in_progress',parent_task_id:v.task_id,claimed_by:'linux-pool-onboarding'});
    expect(tasks[0].payload.linux_onboarding.nonce).toMatch(/^[a-f0-9]{64}$/);await service.get(v.id);await service.reconcile();
    expect((await db.query("SELECT id FROM tasks WHERE payload ? 'linux_onboarding'")).rows).toHaveLength(1);
  });
  it('exit=0或伪造服务成功不能激活设备，且允许针对失败回执重试', async () => {
    const v = await service.create(input, key); await finish(v, { verified: false });
    expect((await service.get(v.id)).status).toBe('failed');
    expect((await db.query('SELECT * FROM system_registry')).rows).toHaveLength(0);
    const retried = await service.retry(v.id);
    expect(retried.id).toBe(v.id); expect(retried.task_id).not.toBe(v.task_id);
    expect(retried.status).toBe('queued');
  });
  it('重复重试进行中的接入不能启动第二个安装器', async () => {
    const v = await service.create(input, key);
    await expect(service.retry(v.id)).rejects.toMatchObject({ status: 409 });
    await db.query("UPDATE tasks SET status='failed' WHERE id=$1", [v.task_id]);
    const results = await Promise.allSettled([service.retry(v.id), service.retry(v.id)]);
    expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect((await db.query('SELECT * FROM tasks')).rows).toHaveLength(2);
  });
  it('验收后名称发生冲突不会覆盖台账，也不阻塞其他接入', async () => {
    const v = await service.create(input, key); await finish(v);
    await db.query(`INSERT INTO system_registry(id,type,name,status,metadata) VALUES($1,'machine',$2,'active','{}')`, [randomUUID(), input.name]);
    await service.reconcile();
    expect((await service.get(v.id)).status).toBe('failed');
    expect((await db.query('SELECT * FROM system_registry')).rows[0].id).not.toBe(v.id);
  });
  it('采集器重启后接受新时间戳的低序号，拒绝旧时间戳回放', async () => {
    const v = await service.create(input, key); await finish(v); await service.reconcile();
    await db.query(`UPDATE system_registry SET metadata=jsonb_set(jsonb_set(metadata,'{onboarding,next_probe_at}','"2020-01-01T00:00:00Z"'),'{node_health,sequence}','1000')`);
    await service.scheduleProbes();
    const probe = (await db.query("SELECT * FROM tasks WHERE payload->'node_onboarding'->>'mode'='sample'")).rows[0];
    await finish({ id: v.id, task_id: probe.id }, { mode: 'sample' });
    await service.reconcile();
    expect((await db.query('SELECT * FROM system_registry')).rows[0].metadata.node_health.sequence).toBe(2);
    const old = new Date(Date.now()-30000).toISOString();
    const report = JSON.parse((await db.query('SELECT * FROM tasks WHERE id=$1',[probe.id])).rows[0].result.script.stdout);
    report.health.observed_at = old; report.health.sequence = 5000;
    await db.query(`UPDATE tasks SET payload=jsonb_set(payload,'{node_onboarding,reconciled}','false'),result=$2 WHERE id=$1`, [probe.id, JSON.stringify({script:{exit_code:0,stdout:JSON.stringify(report)}})]);
    await service.reconcile();
    expect((await db.query('SELECT * FROM system_registry')).rows[0].metadata.node_health.sequence).toBe(2);
  });
  it('后续健康采样也只读取原任务SSH请求，设备metadata不得改地址或任务来源',async()=>{
    const v=await service.create(input,key);await finish(v);await service.reconcile();
    await db.query("UPDATE system_registry SET metadata=jsonb_set(jsonb_set(metadata,'{onboarding,request,address}','\"attacker.invalid\"'),'{onboarding,next_probe_at}','\"2020-01-01T00:00:00Z\"')");
    await service.scheduleProbes();const probe=(await db.query("SELECT payload FROM tasks WHERE payload->'node_onboarding'->>'mode'='sample'")).rows[0];
    expect(probe.payload.node_onboarding.request.address).toBe(input.address);
  });
  it('已失败接入允许修正连接字段，保留节点身份与原任务证据', async () => {
    const v = await service.create(input, key);
    await db.query("UPDATE tasks SET status='failed' WHERE id=$1", [v.task_id]);
    const corrected = await service.create({ ...input, ssh_user: 'correct-user' }, randomUUID());
    expect(corrected.id).toBe(v.id); expect(corrected.task_id).not.toBe(v.task_id);
    const old = (await db.query('SELECT * FROM tasks WHERE id=$1', [v.task_id])).rows[0];
    expect(old.payload.node_onboarding.request.ssh_user).toBe(input.ssh_user);
  });
  it('前三台采样被阻塞不应饿死后续节点', async () => {
    for (let i = 0; i < 4; i++) {
      const name = `node-${i}`;
      const v = await service.create({ ...input, name, address: `192.0.2.${10+i}` }, randomUUID());
      await finish(v, { name }); await service.reconcile();
    }
    await db.query(`UPDATE system_registry SET metadata=jsonb_set(metadata,'{onboarding,next_probe_at}','"2020-01-01T00:00:00Z"')`);
    expect((await service.scheduleProbes()).scheduled).toBe(3);
    await db.query("UPDATE tasks SET status='blocked' WHERE payload->'node_onboarding'->>'mode'='sample'");
    await db.query(`UPDATE system_registry SET metadata=jsonb_set(metadata,'{onboarding,next_probe_at}','"2020-01-01T00:00:00Z"')`);
    expect((await service.scheduleProbes()).scheduled).toBe(1);
  });
  it('完成脚本后重复提交返回成功前必须登记设备', async () => {
    const v = await service.create(input, key); await finish(v);
    expect((await service.create(input, key)).status).toBe('completed');
    expect((await db.query('SELECT * FROM system_registry')).rows).toHaveLength(1);
  });
  it('后台对账无需用户打开页面，并为已接入节点建立受限健康采样任务', async () => {
    const v = await service.create(input, key); await finish(v);
    await service.reconcile();
    expect((await db.query('SELECT * FROM system_registry')).rows).toHaveLength(1);
    await db.query(`UPDATE system_registry SET metadata=jsonb_set(metadata,'{onboarding,next_probe_at}','"2020-01-01T00:00:00Z"')`);
    await service.scheduleProbes(); await service.scheduleProbes();
    const tasks = (await db.query("SELECT * FROM tasks WHERE payload->'node_onboarding'->>'mode'='sample'")).rows;
    expect(tasks).toHaveLength(1);
    expect(tasks[0].payload.node_onboarding.id).toBe(v.id);
    expect((await service.list()).items).toHaveLength(1);
  });

  describe('健康采集独立脚本通道', () => {
    const select = () => selectNextDispatchableTask(null, [], { codeOnly: true });

    async function prepareProbe() {
      const view = await service.create(input, key);
      expect(await select()).toBeNull();
      await finish(view);
      await service.reconcile();
      await db.query(`UPDATE system_registry SET metadata=jsonb_set(metadata,'{onboarding,next_probe_at}','"2020-01-01T00:00:00Z"')`);
      return view;
    }

    async function schedule() {
      const view = await prepareProbe();
      expect((await service.scheduleProbes()).scheduled).toBe(1);
      const { rows: [sample] } = await db.query("SELECT * FROM tasks WHERE status='queued'");
      expect(sample.payload.node_onboarding.mode).toBe('sample');
      return { view, sample };
    }

    it('通用池已占用时仍可选中和认领采集单，执行中不新增通用占用', async () => {
      await db.query("INSERT INTO tasks(task_type,status,payload) VALUES('research','in_progress','{}')");
      expect(await countAutoDispatchInProgress()).toBe(1);
      const { sample } = await schedule();
      const candidate = await select();
      expect(candidate?.id).toBe(sample.id);
      expect(await selectNextDispatchableTask(null, [], { excludeCode: true })).toBeNull();
      expect((await claimDispatchCandidate(db, candidate, 'test', { codeOnly: true })).rowCount).toBe(1);
      expect(await prepareScriptDispatch(candidate, { pool: db })).toMatchObject({ outcome: 'proceed' });
      await db.query("UPDATE tasks SET status='in_progress',payload=payload || $2 WHERE id=$1",
        [sample.id, { script_run_id: scriptRunIdFor(sample.id, 1) }]);
      expect(await countAutoDispatchInProgress()).toBe(1);
    });

    it('真实脚本失败结算后可在授权期内独立重试，伪造重试时间无效', async () => {
      const { sample } = await schedule();
      const runId = scriptRunIdFor(sample.id, 1);
      const hostId = sample.payload.host;
      const { rows: [running] } = await db.query(`UPDATE tasks SET status='in_progress',payload=payload || $2
        WHERE id=$1 RETURNING *`, [sample.id, { host_id: hostId, script_run_id: runId }]);
      await db.query("INSERT INTO task_runs(task_id,run_id,status) VALUES($1,$2,'running')", [sample.id, runId]);
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(Date.now() - 61_000);
        expect(await settleScriptRun(db, running, { exit: 1, timedOut: false, stdout: '', stderr: '' },
          { hostId, runId })).toBe('retried');
      } finally { vi.useRealTimers(); }
      const retry = await select();
      expect(retry?.id).toBe(sample.id);
      await db.query(`UPDATE tasks SET payload=jsonb_set(payload,'{next_run_at}','"2020-01-01T00:00:00Z"')
        WHERE id=$1`, [sample.id]);
      expect(await select()).toBeNull();
    });

    it('脚本主机并发已满时释放采集认领', async () => {
      const { sample } = await schedule();
      await db.query(`INSERT INTO tasks(task_type,executor_kind,status,payload)
        VALUES('script_run','script','in_progress',$1)`, [{ host_id: sample.payload.host }]);
      const candidate = await select();
      expect((await claimDispatchCandidate(db, candidate, 'test', { codeOnly: true })).rowCount).toBe(1);
      const result = await prepareScriptDispatch(candidate, { pool: db, env: { SCRIPT_HOST_CONCURRENCY: '1' } });
      expect(result.outcome).toBe('skip');
      expect((await select())?.id).toBe(sample.id);
    });

    it('未找到接入原单的正式来源时不创建采集', async () => {
      const view = await prepareProbe();
      await db.query('DELETE FROM work_routing_receipts WHERE task_id=$1', [view.task_id]);
      expect((await service.scheduleProbes()).scheduled).toBe(0);
      expect((await db.query("SELECT id FROM tasks WHERE status='queued'")).rows).toHaveLength(0);
    });

    it('复制采集参数并自报同格式来源不能获得独立资格，也不能借用其他工作流', async () => {
      const { sample, view } = await schedule();
      await db.query("UPDATE tasks SET status='cancelled' WHERE id=$1", [sample.id]);
      const attempt = sample.payload.node_onboarding.attempt + 1;
      const forged = await createTask({
        db, task_type: 'script_run', title: sample.title, allow_unscoped: true, source: 'api',
        source_id: `node-onboarding:${view.id}:sample:${attempt}`,
        trigger_source: 'node_onboarding', executor_kind: 'script',
        payload: { ...sample.payload, node_onboarding: { ...sample.payload.node_onboarding, attempt } },
      });
      expect(forged.task.id).not.toBe(sample.id);
      expect(await select()).toBeNull();
      const workflow = randomUUID();
      await db.query("INSERT INTO workflows VALUES($1,'active')", [workflow]);
      const flags = { runtime_requires_llm: false, workflow_id: workflow };
      await db.query('UPDATE tasks SET payload=payload || $2 WHERE id=$1', [forged.task.id, flags]);
      expect(await select()).toBeNull();
      await db.query("INSERT INTO tasks(task_type,status,payload) VALUES('script_run','queued',$1)", [flags]);
      expect((await select()).payload).toEqual(flags);
    });

    it.each([
      ['命令', { cmd: 'node other.mjs' }],
      ['主机', { host: 'other-worker' }],
      ['环境变量', { env: { TASK_ONBOARDING_REQUEST: 'changed' } }],
      ['冒用执行标识', { script_run_id: 'other' }],
      ['预填主机标识', { host_id: 'other' }],
      ['工作目录', { cwd: '/tmp' }],
      ['产物路径', { artifact_paths: ['/tmp/other'] }],
      ['超时限制', { timeout_sec: 3600 }],
      ['模型调用', { requires_cortex: true }],
    ])('更改%s后不再进入独立通道', async (_, patch) => {
      const { sample } = await schedule();
      expect((await select())?.id).toBe(sample.id);
      await db.query('UPDATE tasks SET payload=payload || $2 WHERE id=$1', [sample.id, patch]);
      expect(await select()).toBeNull();
    });

    it.each([
      ['设备已停用', "UPDATE system_registry SET status='inactive' WHERE id=$1", 'machine'],
      ['接入回执被替换', "UPDATE tasks SET result='{}' WHERE id=$1", 'enroll'],
      ['接入失效', "UPDATE tasks SET status='failed' WHERE id=$1", 'enroll'],
      ['缺少接入回执', 'DELETE FROM work_routing_receipts WHERE task_id=$1', 'enroll'],
      ['缺少采集回执', 'DELETE FROM work_routing_receipts WHERE task_id=$1', 'sample'],
      ['采集授权过期', "UPDATE work_routing_receipts SET created_at=now()-interval '121 seconds' WHERE task_id=$1", 'sample'],
      ['改写命令', `UPDATE tasks SET payload=jsonb_set(payload,'{cmd}','"node other.mjs"') WHERE id=$1`, 'sample'],
    ])('选单后%s，重新选单和原子认领都拒绝', async (_, sql, target) => {
      const { sample, view } = await schedule();
      const candidate = await select();
      expect(candidate?.id).toBe(sample.id);
      const id = { machine: view.id, enroll: view.task_id, sample: sample.id }[target];
      expect((await db.query(sql, [id])).rowCount).toBe(1);
      expect(await select()).toBeNull();
      expect((await claimDispatchCandidate(db, candidate, 'test', { codeOnly: true })).rowCount).toBe(0);
    });
  });
});
