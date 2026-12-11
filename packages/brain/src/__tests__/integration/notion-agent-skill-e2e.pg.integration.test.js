import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, chmod, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIntakeRepositoryFixture } from '../fixtures/task-intake-db.js';
import { hashAgentSkillBundle } from '../../lib/agent-skill-bundle.js';
import { claimAgentApiSkillTask, reapExpiredLeases } from '../../lib/task-lease.js';
import { runAgentApiSkill } from '../../lib/agent-api-skill-runner.js';

const notion = vi.hoisted(() => vi.fn());
vi.mock('../../recurring-notion-sync.js', () => ({ notionReq: notion, getToken: () => 'fixture' }));
import { ingestDelegatedPage, NOTION_TASKS_DB, buildTaskRunNotionBodyBlock, pushTaskRunsForTest } from '../../notion-push-sync.js';

const tenant = 'isolated-e2e';
const commit = 'a'.repeat(40);
const files = [{ path: 'SKILL.md', content: '# 已知技能\n只处理合成输入。\n' }];
const skill = { name: 'known', source_commit: commit, bundle_sha256: hashAgentSkillBundle(files) };
const env = { NOTION_AGENT_API_SKILL_ENABLED: 'true', AGENT_API_SKILLS_ENABLED: 'true', OPENAI_AGENTS_API_KEY: 'fixture-key', AGENT_SKILL_BUNDLE_ROOT: '/fixture/bundles', NOTION_TENANT_MAP: JSON.stringify({ [NOTION_TASKS_DB]: tenant }) };
let admin, pool, schema, repository, temp, bundleRoot;

beforeAll(async () => {
  const { DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD } = process.env;
  if (!['127.0.0.1', 'localhost'].includes(DB_HOST) || DB_NAME !== 'cecelia_scratch' || !/^\d+$/.test(DB_PORT || '') || Number(DB_PORT) < 1 || Number(DB_PORT) > 65535 || !DB_USER || !DB_PASSWORD)
    throw Error('必须显式指定本机、cecelia_scratch、合法端口和测试用户');
  const config = { host: DB_HOST, port: Number(DB_PORT), database: DB_NAME, user: DB_USER, password: DB_PASSWORD, connectionTimeoutMillis: 3000 };
  admin = new pg.Pool(config);
  const identity = (await admin.query('SELECT current_database() AS name')).rows[0];
  if (identity.name !== 'cecelia_scratch') throw Error('数据库身份不匹配');
  const candidateSchema = `agent_e2e_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE SCHEMA ${candidateSchema}`);
  schema = candidateSchema;
  pool = new pg.Pool({ ...config, max: 6, options: `-c search_path=${schema} -c statement_timeout=5000` });
  for (const table of ['tasks', 'work_routing_receipts', 'cecelia_events', 'task_events', 'map_scope_repositories', 'map_projection_runs', 'map_projection_nodes', 'initiative_runs', 'skill_registry', 'task_runs', 'task_leases', 'device_locks', 'workflows', 'projection_links', 'run_definition_bindings', 'workflow_definition_versions']) {
    await pool.query(`CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING ALL)`);
  }
  await pool.query('ALTER TABLE work_routing_receipts ADD FOREIGN KEY(task_id) REFERENCES tasks(id)');
  await pool.query('ALTER TABLE task_runs ADD FOREIGN KEY(task_id) REFERENCES tasks(id)');
  await pool.query('ALTER TABLE task_leases ADD FOREIGN KEY(task_id) REFERENCES tasks(id)');
  await pool.query(`CREATE SEQUENCE ${schema}.events_id_seq`);
  await pool.query(`ALTER TABLE cecelia_events ALTER COLUMN id SET DEFAULT nextval('${schema}.events_id_seq')`);
  await pool.query(`CREATE SEQUENCE ${schema}.task_events_id_seq`);
  await pool.query(`ALTER TABLE task_events ALTER COLUMN id SET DEFAULT nextval('${schema}.task_events_id_seq')`);
  const externalSequences = await pool.query(`SELECT c.relname, a.attname FROM pg_attrdef d
    JOIN pg_class c ON c.oid=d.adrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=d.adnum
    JOIN pg_depend dep ON dep.classid='pg_attrdef'::regclass AND dep.objid=d.oid
      AND dep.refclassid='pg_class'::regclass
    JOIN pg_class seq ON seq.oid=dep.refobjid AND seq.relkind='S'
    JOIN pg_namespace seq_ns ON seq_ns.oid=seq.relnamespace
    WHERE n.nspname=$1 AND seq_ns.oid<>n.oid`, [schema]);
  if (externalSequences.rows.length) throw Error('隔离表包含外部序列默认值');
  repository = createIntakeRepositoryFixture();
  await pool.query(`INSERT INTO map_scope_repositories(scope_key,repo,adapter_key,adapter_config) VALUES('cecelia','cecelia','repository-v1',$1::jsonb)`, [JSON.stringify({ path: repository.path, aliases: ['perfectuser21/cecelia'] })]);
  const projection = randomUUID();
  await pool.query(`INSERT INTO map_projection_runs(id,scope_key,manifest_version_id,manifest_digest,fact_revisions,projector_version,projection_digest,status,activated_at) VALUES($1,'cecelia',$2,$3,'{}','intake-test-v1',$3,'active',NOW())`, [projection, randomUUID(), 'b'.repeat(64)]);
  await pool.query(`INSERT INTO map_projection_nodes(run_id,node_id,node_type,node_key,name) VALUES($1,$2,'capability','F1','任务接单')`, [projection, 'c'.repeat(64)]);
  await pool.query('INSERT INTO skill_registry(name,status,metadata) VALUES($1,$2,$3)', [skill.name, 'active', JSON.stringify({ agent_api: skill })]);
  temp = await mkdtemp(join(tmpdir(), 'agent-skill-e2e-'));
  bundleRoot = await realpath(temp);
  const directory = join(bundleRoot, commit, skill.name);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'SKILL.md'), files[0].content, { mode: 0o444 });
  await chmod(directory, 0o555);
  notion.mockImplementation(async (_token, _path, method) => method === 'GET'
    ? { results: [{ type: 'paragraph', paragraph: { rich_text: [{ plain_text: '合成正文' }] } }], has_more: false } : {});
}, 30000);

afterAll(async () => {
  await pool?.end();
  try { if (schema) await admin.query(`DROP SCHEMA ${schema} CASCADE`); }
  finally {
    await admin?.end();
    repository?.close();
    if (temp) { await chmod(join(temp, commit, skill.name), 0o755).catch(() => {}); await rm(temp, { recursive: true, force: true }); }
  }
});

async function intake() {
  const pageId = randomUUID();
  const page = { object: 'page', id: pageId, parent: { type: 'database_id', database_id: NOTION_TASKS_DB }, properties: {
    Name: { title: [{ plain_text: '合成任务' }] }, Description: { rich_text: [{ plain_text: '[agent-api-skill:known]' }] }, Status: { status: { name: 'Delegated' } },
  } };
  const received = await ingestDelegatedPage(pool, 'fixture', page, { env: { ...env, AGENT_SKILL_BUNDLE_ROOT: bundleRoot } });
  expect(received).toMatchObject({ kind: 'qiumi_task', dispatch: 'agents-api-skill' });
  const task = (await pool.query('SELECT * FROM tasks WHERE id=$1', [received.taskId])).rows[0];
  expect(task).toMatchObject({ tenant_id: tenant, status: 'queued', description: '合成正文', payload: { execution_mode: 'agents-api-skill', tenant_id: tenant, notion_page_id: pageId, agent_api_skill: skill } });
  return { task, pageId };
}

async function claim() {
  const owned = await claimAgentApiSkillTask(pool, { claimer: 'e2e-worker' });
  expect(owned).toBeTruthy();
  const lease = (await pool.query('SELECT * FROM task_leases WHERE task_id=$1', [owned.id])).rows[0];
  expect(lease).toMatchObject({ claimer: owned.claimed_by, source: 'claim', released_at: null });
  return { taskId: owned.id, tenantId: owned.tenant_id, owner: { claimer: owned.claimed_by, claimEpoch: owned.claim_epoch } };
}
const options = runAgent => ({ pool, readConfig: () => ({ apiKey: 'fixture', model: 'fixture-model', bundleRoot }), runAgent });

it.each(['paused', 'hold', 'resume', 'expired', 'expired-unreaped', 'timeout'])('迟到结果保留 %s 状态及原运行', async phase => {
  const { task } = await intake(); const input = await claim();
  const agent = vi.fn(async () => {
    if (phase === 'paused') await pool.query("UPDATE tasks SET status='paused' WHERE id=$1", [task.id]);
    if (phase === 'hold' || phase === 'resume') {
      await pool.query("UPDATE tasks SET status='blocked',blocked_at=now(),blocked_reason='owner_hold',blocked_detail=$2 WHERE id=$1", [task.id, JSON.stringify({message:'人工暂停'})]);
      if (phase === 'resume') await pool.query("UPDATE tasks SET status='queued',claimed_by=NULL,claimed_at=NULL,blocked_reason=NULL,blocked_detail=NULL WHERE id=$1", [task.id]);
    }
    if (phase !== 'paused') {
      await pool.query("UPDATE task_leases SET lease_until=now()-interval '1 second' WHERE task_id=$1", [task.id]);
      if (phase !== 'expired-unreaped') await reapExpiredLeases(pool);
    }
    if (phase === 'timeout') throw Object.assign(new Error('timeout'), { code: 'AGENTS_TIMEOUT' });
    return {text:'迟到的真实结果',sessionId:'sess_hold',cleanupStatus:'deleted'};
  });
  const outcome = await runAgentApiSkill(input, options(agent));
  expect(outcome.state, JSON.stringify(outcome)).toBe(phase === 'timeout' ? 'uncertain' : 'success');
  const saved = (await pool.query('SELECT * FROM tasks WHERE id=$1', [task.id])).rows[0];
  const runs = (await pool.query('SELECT * FROM task_runs WHERE task_id=$1', [task.id])).rows;
  expect(saved.status).toBe(phase === 'paused' ? 'paused' : phase === 'resume' ? 'queued' : 'blocked');
  if (phase === 'hold') expect(saved).toMatchObject({blocked_reason:'owner_hold',blocked_detail:{message:'人工暂停'}});
  if (phase === 'expired' || phase === 'expired-unreaped' || phase === 'timeout') expect(saved.blocked_reason).toBe('needs_review');
  expect(saved.result.agent_api_skill.state).toBe(phase === 'timeout' ? 'uncertain' : 'success');
  expect(runs).toHaveLength(1);
  if (phase === 'timeout') expect(runs[0]).toMatchObject({status:'running',ended_at:null});
  else {
    expect(runs[0]).toMatchObject({status:'success',result:{agent_api_skill:{output_text:'迟到的真实结果'}}});
    expect(saved.result.agent_api_skill_delivery).toMatchObject({run:{state:'pending'},task:null});
  }
  expect(await claimAgentApiSkillTask(pool,{claimer:'duplicate'})).toBeNull();
  if (phase === 'resume') {
    const resumed = (await pool.query('SELECT status,blocked_reason,blocked_detail,result FROM tasks WHERE id=$1', [task.id])).rows[0];
    expect(resumed).toMatchObject({status:'blocked',blocked_reason:'needs_review',blocked_detail:{reason:'agent_skill_prior_run_requires_review'},result:{agent_api_skill:{output_text:'迟到的真实结果'}}});
  }
  expect(agent).toHaveBeenCalledTimes(1);
});

it.each(['new-owner', 'new-epoch', 'new-run'])('迟到回执遇到 %s 不改旧运行或新拥有者', async kind => {
  const { task } = await intake(); const input = await claim();
  const agent = vi.fn(async () => {
    if (kind === 'new-run') {
      await pool.query("INSERT INTO task_runs(task_id,run_id,status,context) VALUES($1,$2,'running','{}')", [task.id, randomUUID()]);
    } else {
      await pool.query("UPDATE task_leases SET claimer=$2,claimed_at=claimed_at+interval '1 second',lease_until=now()+interval '5 minutes',released_at=NULL WHERE task_id=$1", [task.id, kind === 'new-owner' ? 'new-worker' : input.owner.claimer]);
      await pool.query("UPDATE tasks SET claimed_by=(SELECT claimer FROM task_leases WHERE task_id=$1),claimed_at=(SELECT claimed_at FROM task_leases WHERE task_id=$1) WHERE id=$1", [task.id]);
    }
    return {text:'旧运行结果',sessionId:'sess_old',cleanupStatus:'deleted'};
  });
  expect(await runAgentApiSkill(input, options(agent))).toMatchObject({state:'uncertain',reason:'agent_settlement_unconfirmed'});
  const saved = (await pool.query('SELECT * FROM tasks WHERE id=$1', [task.id])).rows[0];
  const runs = (await pool.query('SELECT * FROM task_runs WHERE task_id=$1 ORDER BY started_at', [task.id])).rows;
  expect(saved.result.agent_api_skill.state).toBe('submitted_or_unknown');
  expect(runs.find(r => r.run_id === saved.result.agent_api_skill.run_id)).toMatchObject({status:'running',ended_at:null});
  if (kind !== 'new-run') expect(saved.claimed_by).toBe(kind === 'new-owner' ? 'new-worker' : input.owner.claimer);
  expect(agent).toHaveBeenCalledTimes(1);
});

it('从 Notion 入站到真实运行账本及投影，重放不重复发送', async () => {
  const { task, pageId } = await intake();
  const input = await claim();
  expect(input.taskId).toBe(task.id);
  const agent = vi.fn(async (_request, bundle) => {
    expect(bundle).toEqual({ name: 'known', files });
    return { text: '合成执行结果', sessionId: 'sess_fixture', cleanupStatus: 'deleted' };
  });
  expect(await runAgentApiSkill(input, options(agent))).toMatchObject({ state: 'success', output_text: '合成执行结果' });
  const saved = (await pool.query('SELECT * FROM tasks WHERE id=$1', [task.id])).rows[0];
  const runs = (await pool.query('SELECT * FROM task_runs WHERE task_id=$1', [task.id])).rows;
  expect(saved).toMatchObject({ status: 'completed', result: { agent_api_skill: { state: 'success', output_text: '合成执行结果' }, agent_api_skill_delivery: {run:{state:'pending',event:{eventType:'run.finished',payload:{taskId:task.id,status:'success'}}},task:{state:'pending',status:'completed'}} } });
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ task_id: task.id, run_id: saved.result.agent_api_skill.run_id, status: 'success', context: { source: 'agents-api-skill' }, result: { agent_api_skill: { output_text: '合成执行结果', cleanup_status: 'deleted' } } });
  expect(runs[0].context.agent_api_skill).toMatchObject({task_id:task.id,tenant_id:tenant,notion_page_id:pageId});
  expect(saved.notion_id).toBeNull();
  const projection = JSON.stringify(buildTaskRunNotionBodyBlock({ ...runs[0], task_payload: saved.payload }));
  expect(projection).toContain('合成执行结果');
  expect(projection).toContain(pageId.replaceAll('-', ''));
  // 真实 PG 查询读取 task/run 冻结身份，Notion 与投影记账全部模拟，绝不写入真实 Notion。
  const projectionPool = {
    query: async (sql, params) => {
      const text=String(sql);
      if (/FROM notion_projection_map/.test(text)) return {rows:[{notion_db_id:text.includes("brain_table = 'tasks'") ? NOTION_TASKS_DB : 'fixture-runs'}]};
      if (/FROM projection_targets/.test(text)) return {rows:[]};
      if (/FROM task_runs r/.test(text)) {
        const result=await pool.query(sql,params);
        return {rows:result.rows.filter(row=>row.task_id===task.id)};
      }
      return {rows:[]};
    },
    connect: async () => ({query:async sql=>/pg_try_advisory_lock/.test(String(sql))
      ? {rows:[{locked:true}]} : /SELECT id FROM task_runs WHERE/.test(String(sql)) ? {rows:[{id:runs[0].id}]} : {rows:[]},release(){}}),
  };
  const previousNotion=notion.getMockImplementation();
  const blocks=[];
  notion.mockImplementation(async (_token,path,method,body) => {
    if(path === '/databases/fixture-runs' && method === 'GET') return {properties:{}};
    if(path === '/pages' && method === 'POST') return {id:'fixture-run-page'};
    if(path === '/blocks/fixture-run-page/children' && method === 'PATCH') {
      blocks.push({...structuredClone(body.children[0]),id:'fixture-block'}); return {};
    }
    if(method === 'GET' && path.startsWith('/blocks/fixture-run-page/children?')) return {results:blocks,has_more:false};
    if(method === 'GET' && path.startsWith('/blocks/fixture-block/children?')) return {results:blocks[0]?.toggle.children ?? [],has_more:false};
    return {};
  });
  await pushTaskRunsForTest(projectionPool,'fixture');
  const post=notion.mock.calls.find(c=>c[1]==='/pages' && c[2]==='POST');
  notion.mockImplementation(previousNotion);
  expect(post?.[3]?.properties?.Task).toEqual({relation:[{id:pageId}]});
  expect(JSON.stringify(blocks)).toContain('合成执行结果');
  expect((await runAgentApiSkill(input, options(agent))).state).toBe('success');
  expect(agent).toHaveBeenCalledTimes(1);
});

it('并发领取同一入站任务最多一次', async () => {
  const { task } = await intake();
  const claims = await Promise.all(['one', 'two'].map(claimer => claimAgentApiSkillTask(pool, { claimer })));
  expect(claims.filter(Boolean)).toHaveLength(1);
  expect(claims.find(Boolean).id).toBe(task.id);
  expect((await pool.query('SELECT * FROM task_leases WHERE task_id=$1', [task.id])).rows).toHaveLength(1);
});

it.each([
  ['确定失败', 'AGENTS_TURN_FAILED', 'failed', 'failed', 'deleted'],
  ['超时未知', 'AGENTS_TIMEOUT', 'blocked', 'running', 'unconfirmed'],
])('%s保留清理证据，重放不重复发送', async (_label, code, taskStatus, runStatus, cleanupStatus) => {
  const { task } = await intake();
  const input = await claim();
  expect(input.taskId).toBe(task.id);
  const agent = vi.fn().mockRejectedValue(Object.assign(new Error('fixture error'), { code, cleanupStatus }));
  const outcome = await runAgentApiSkill(input, options(agent));
  expect(outcome.state).toBe(taskStatus === 'failed' ? 'failed' : 'uncertain');
  const saved = (await pool.query('SELECT * FROM tasks WHERE id=$1', [task.id])).rows[0];
  const runs = (await pool.query('SELECT * FROM task_runs WHERE task_id=$1', [task.id])).rows;
  expect(saved.status).toBe(taskStatus);
  expect(saved.result.agent_api_skill.cleanup_status).toBe(cleanupStatus);
  expect(runs).toHaveLength(1);
  expect(runs[0].status).toBe(runStatus);
  if (taskStatus === 'blocked') expect(saved.blocked_detail.execution_unknown).toBe(true);
  expect((await runAgentApiSkill(input, options(agent))).state).toBe(taskStatus === 'failed' ? 'failed' : 'uncertain');
  expect(agent).toHaveBeenCalledTimes(1);
});
