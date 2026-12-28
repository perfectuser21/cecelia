import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { reconcileManagedCodingExit } from '../../lib/managed-coding-exit-reconcile.js';

export function managedExitNewCases({ database, identity, launch }) {
  const pool = { query: (...args) => database().query(...args), connect: (...args) => database().connect(...args) };

async function exitedWithoutCandidate() {
  const id = randomUUID(), run = randomUUID();
  const fields = { ...identity, task_id: id, run_id: run, repo: 'perfectuser21/cecelia' };
  const { rows: [task] } = await pool.query(`INSERT INTO tasks(id,task_type,status,executor_kind,claimed_by,claimed_at,payload,result)
    VALUES($1,'codex_dev','in_progress','external-worker','brain-tick-7',NOW()-interval '5 minutes',$2,'{}')
    RETURNING claimed_by,claimed_at::text AS claimed_at`,
  [id, { base_repo: fields.repo, branch: fields.branch, current_run_id: run }]);
  const receipt = { ...fields, schema_version: 'fleet-coding-inspect/v1', status: 'exited', exit_code: 1,
    signal: null, claimed_by: task.claimed_by, claimed_at: task.claimed_at,
    observed_at: new Date().toISOString(), retry_safe: false };
  await pool.query(`INSERT INTO task_runs(task_id,run_id,status,ended_at,error_message,context,result)
    VALUES($1,$2,'failed',NOW(),'managed_coding_worker_exited',$3,$4)`,
  [id, run, { coding_launch: { ...launch, ...fields } }, { managed_coding_exit: receipt, exit_code: 1 }]);
  await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)", [id, receipt]);
  const request = { claimer: task.claimed_by, claim_epoch: task.claimed_at, run_id: run };
  const inspect = vi.fn(async () => ({ ...fields, schema_version: 'fleet-coding-inspect/v1', status: 'exited', exit_code: 1, signal: null }));
  const { recoverExitedManagedCoding } = await import('../../lib/managed-coding-exit-targeted.js');
  const recover = (options = {}) => recoverExitedManagedCoding({ pool, taskId: id, request }, { inspect, ...options });
  return { id, run, request, receipt, inspect, recover };
}

it('无租约的历史退出只按原运行定向核验并阻塞，重复请求不再写入', async () => {
  const f = await exitedWithoutCandidate();
  expect(await f.recover()).toEqual({ status: 'blocked' });
  expect(await f.recover()).toEqual({ status: 'blocked', replay: true });
  expect(f.inspect).toHaveBeenCalledOnce();
  expect((await pool.query('SELECT status,claimed_by FROM tasks WHERE id=$1', [f.id])).rows[0])
    .toEqual({ status: 'blocked', claimed_by: 'brain-tick-7' });
  expect((await pool.query("SELECT count(*)::int n FROM task_events WHERE task_id=$1 AND event_type='managed_coding_exit_task_blocked'", [f.id])).rows[0].n).toBe(1);
});

it.each([
  "INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",
  'INSERT INTO callback_queue(task_id) VALUES($1)',
  "INSERT INTO task_runs(task_id,run_id,status) VALUES($1,gen_random_uuid()::text,'running')",
  "INSERT INTO task_leases(task_id,claimer,claimed_at) VALUES($1,'other',NOW())",
])('历史恢复遇到停止、其他运行、回调或冲突租约不改变任务 %s', async sql => {
  const f = await exitedWithoutCandidate();
  await pool.query(sql, [f.id]);
  expect(await f.recover()).toEqual({ status: 'conflict' });
  expect((await pool.query('SELECT status FROM tasks WHERE id=$1', [f.id])).rows[0].status).toBe('in_progress');
});

it('远端核验期间运行身份变化时不得更改任务', async () => {
  const f = await exitedWithoutCandidate();
  expect(await f.recover({ inspect: async () => {
    await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{current_run_id}',to_jsonb($2::text)) WHERE id=$1", [f.id, randomUUID()]);
    return f.inspect();
  } })).toEqual({ status: 'changed' });
  expect((await pool.query('SELECT status FROM tasks WHERE id=$1', [f.id])).rows[0].status).toBe('in_progress');
});

it('定向历史回收入口必须内服鉴权且严格限定原任务和运行身份', async () => {
  const express = (await import('express')).default;
  const request = (await import('supertest')).default;
  const { createCodingMergeGateRouter } = await import('../../routes/coding-merge-gate.js');
  const f = await exitedWithoutCandidate();
  const app = express().use(express.json()).use(createCodingMergeGateRouter({ pool }));
  const body = { task_id: f.id, ...f.request };
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', 'fixture-only');
  try {
    await request(app).post('/managed-exit/recover').send(body).expect(401);
    await request(app).get(`/managed-exit/${f.id}`).expect(401);
    const read = await request(app).get(`/managed-exit/${f.id}`).set('X-Internal-Token', 'fixture-only').expect(200);
    expect(read.body).toMatchObject({ task_id:f.id, run_id:f.run, claim_epoch:f.request.claim_epoch, claimer:f.request.claimer });
    await request(app).post('/managed-exit/recover').set('X-Internal-Token', 'fixture-only')
      .send({ ...body, unexpected: true }).expect(400);
    await request(app).post('/managed-exit/recover').set('X-Internal-Token', 'fixture-only')
      .send({ ...body, claimer: 'other' }).expect(409);
    expect((await pool.query('SELECT status FROM tasks WHERE id=$1', [f.id])).rows[0].status).toBe('in_progress');
  } finally { vi.unstubAllEnvs(); }
});

it.each([
  "INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",
  "INSERT INTO task_leases(task_id,claimer,claimed_at) VALUES($1,'other',NOW())",
])('新退出核验期间出现停止或租约冲突时不改原任务 %s', async sql => {
  const id = randomUUID(), run = randomUUID();
  const fields = { ...identity, task_id: id, run_id: run };
  await pool.query(`INSERT INTO tasks(id,task_type,status,executor_kind,claimed_by,claimed_at,payload,result)
    VALUES($1,'codex_dev','in_progress','external-worker','owner',NOW(),$2,'{}')`,
  [id, { base_repo: fields.repo, branch: fields.branch, current_run_id: run }]);
  await pool.query(`INSERT INTO task_runs(task_id,run_id,status,context,result) VALUES($1,$2,'running',$3,'{}')`,
    [id, run, { coding_launch: { ...launch, ...fields } }]);
  const inspect = async () => {
    await pool.query(sql, [id]);
    return { ...fields, schema_version: 'fleet-coding-inspect/v1', status: 'exited', exit_code: 1, signal: null };
  };
  expect(await reconcileManagedCodingExit({ pool, taskId: id }, { inspect, emit: vi.fn() })).toEqual({ status: 'conflict' });
  expect((await pool.query('SELECT status,claimed_by FROM tasks WHERE id=$1', [id])).rows[0])
    .toEqual({ status: 'in_progress', claimed_by: 'owner' });
  expect((await pool.query('SELECT status FROM task_runs WHERE run_id=$1', [run])).rows[0].status).toBe('running');
});

it('运行写入者持有共享闸时历史回收不写入，释放后允许重试', async () => {
  const f = await exitedWithoutCandidate();
  const holder = await database().connect();
  try {
    await holder.query('BEGIN');
    await holder.query("SELECT pg_advisory_xact_lock_shared(hashtextextended('headed_task_owner:'||$1::text,0))",[f.id]);
    expect(await f.recover()).toEqual({ status: 'conflict' });
    expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[f.id])).rows[0].status).toBe('in_progress');
    await holder.query('ROLLBACK');
    expect(await f.recover()).toEqual({ status: 'blocked' });
  } finally { await holder.query('ROLLBACK'); holder.release(); }
});

it('取消命令真实写入口与回收共享任务互斥，持锁期间不能插入', async () => {
  const f = await exitedWithoutCandidate();
  const { recordProjectionCommand } = await import('../../projection/commands.js');
  await pool.query(`ALTER TABLE projection_commands ADD COLUMN target text, ADD COLUMN external_id text,
    ADD COLUMN payload jsonb, ADD UNIQUE(target,external_id,command_type)`);
  const holder = await database().connect();
  try {
    await holder.query('BEGIN');
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('headed_task_owner:'||$1::text,0))",[f.id]);
    const inserted = recordProjectionCommand(pool, {target:'notion',externalId:f.id,entityType:'tasks',
      entityId:f.id,commandType:'cancel_requested'});
    expect(await Promise.race([inserted.then(() => 'written'),new Promise(resolve => setTimeout(() => resolve('waiting'),40))])).toBe('waiting');
    await holder.query('ROLLBACK');
    expect((await inserted).entity_id).toBe(f.id);
    expect(await f.recover()).toEqual({status:'conflict'});
  } finally { await holder.query('ROLLBACK'); holder.release(); }
});

it('并发中文阻塞请求等待回收后覆盖原阻塞原因，主理人指令不丢失', async () => {
  const f = await exitedWithoutCandidate();
  const { blockTask } = await import('../../task-updater.js');
  const holder = await database().connect();
  try {
    await holder.query('BEGIN');
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('headed_task_owner:'||$1::text,0))",[f.id]);
    await holder.query("UPDATE tasks SET status='blocked',blocked_reason='managed_coding_worker_exited' WHERE id=$1",[f.id]);
    const pending = blockTask(f.id,{reason:'owner_hold',detail:'主理人要求暂停',completionDb:database()});
    expect(await Promise.race([pending.then(()=>'finished'),new Promise(resolve=>setTimeout(()=>resolve('waiting'),40))])).toBe('waiting');
    await holder.query('COMMIT');
    expect((await pending).success).toBe(true);
    expect((await pool.query('SELECT status,blocked_reason FROM tasks WHERE id=$1',[f.id])).rows[0])
      .toEqual({status:'blocked',blocked_reason:'owner_hold'});
    expect(await f.recover()).toEqual({status:'unconfirmed'});
  } finally { await holder.query('ROLLBACK'); holder.release(); }
});

it('受管无改动正常退出一轮后，原生 runner 非零交回并由回收入口阻塞原单', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, chmodSync, existsSync, readFileSync, rmSync } = await import('node:fs');
  const { join, resolve, dirname } = await import('node:path');
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const { RECEIPT_FILES } = await import('../../../scripts/fleet-worker/coding-poteto.cjs');
  const root=mkdtempSync('/tmp/no-change-lifecycle-'),calls=join(root,'calls');
  const id=randomUUID(),run=randomUUID(),actor='brain-tick-7',base='a'.repeat(40),branch='cp-no-change';
  const fields={...identity,task_id:id,run_id:run,repo:'perfectuser21/cecelia',branch};
  await pool.query(`INSERT INTO tasks(id,task_type,status,executor_kind,claimed_by,claimed_at,payload,result)
    VALUES($1,'codex_dev','in_progress','external-worker',$2,NOW(),$3,'{}')`,
    [id,actor,{repo:'cecelia',base_repo:fields.repo,base_sha:base,branch,current_run_id:run}]);
  await pool.query(`INSERT INTO task_runs(task_id,run_id,status,context,result) VALUES($1,$2,'running',$3,'{}')`,
    [id,run,{coding_launch:{...fields,schema_version:'fleet-coding-start/v1',status:'accepted'}}]);
  const task=(await pool.query('SELECT claimed_at FROM tasks WHERE id=$1',[id])).rows[0];
  const proposal={schema_version:'pstack-no-change-proposal/v1',task_id:id,run_id:run,actor,base_sha:base,verdict:'review_requested',evidence:'独立验收前调查'};
  const server=createServer((req,res)=>{if(req.url===`/api/brain/tasks/${id}/managed-workspace-resume?run_id=${run}`){res.writeHead(204);res.end();return;}res.setHeader('Content-Type','application/json');res.end(JSON.stringify({id,title:'调查',
    description:'无剩余问题则不造改动',status:'in_progress',claimed_by:actor,claimed_at:task.claimed_at,
    payload:{current_run_id:run,branch,base_sha:base,base_repo:fields.repo},result:existsSync(calls)?{coding_no_change_proposal:proposal}:{}}));});
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  try {
    const source=process.cwd(),target=join(root,'packages/brain/scripts/codex-bridge/runner.sh');
    mkdirSync(dirname(target),{recursive:true});writeFileSync(target,readFileSync(join(source,'scripts/codex-bridge/runner.sh'),'utf8')
      .replace('if ! require_managed_model_hook; then','if false; then'));
    for(const file of RECEIPT_FILES){const dest=join(root,'packages/brain',file);mkdirSync(dirname(dest),{recursive:true});copyFileSync(join(source,file),dest);}
    mkdirSync(join(root,'scripts'));writeFileSync(join(root,'.skills-source.json'),'{}');
    writeFileSync(join(root,'scripts/ensure-skills-source.sh'),'mkdir -p "$1/.claude/skills/dev"\nprintf fixed > "$1/.claude/skills/dev/SKILL.md"\n');
    const bin=join(root,'bin');mkdirSync(bin);const codex=join(bin,'codex');
    writeFileSync(codex,'#!/bin/sh\necho launch >> "$CALLS"\nexit 0\n');chmodSync(codex,0o755);
    writeFileSync(join(bin,'sleep'),'#!/bin/sh\nexit 0\n',{mode:0o755});
    const managed=join(root,'managed.json');writeFileSync(managed,JSON.stringify(['-c','default_permissions=\"fixture\"','-c','permissions={}']));
    const env={PATH:`${bin}:${process.env.PATH}`,HOME:root,LANG:'C.UTF-8',CODEX_BIN:codex,CODEX_HOME:join(root,'account'),
      CODEX_MANAGED_ARGS_FILE:managed,POTETO_EXPECTED_RUN:run,POTETO_EXPECTED_OWNER:actor,CODEX_MAX_RETRIES:'3',CALLS:calls,
      BRAIN_API_URL:`http://127.0.0.1:${server.address().port}`};
    const execute=(cmd,args)=>new Promise((ok,fail)=>{const child=spawn(cmd,args,{cwd:root,env,stdio:'ignore'});child.on('error',fail);child.on('close',ok);});
    expect(await execute('git',['init','-q',root])).toBe(0);
    const exitCode=await execute('bash',[target,'--task-id',id,'--branch',branch]);expect(exitCode).toBe(1);
    expect(readFileSync(calls,'utf8').trim().split('\n')).toHaveLength(1);
    const inspected={...fields,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:exitCode,signal:null};
    expect(await reconcileManagedCodingExit({pool,taskId:id},{inspect:async()=>inspected,emit:vi.fn()})).toEqual({status:'failed'});
    expect((await pool.query('SELECT status,blocked_reason FROM tasks WHERE id=$1',[id])).rows[0])
      .toEqual({status:'blocked',blocked_reason:'managed_coding_worker_exited'});
  } finally {server.closeAllConnections();await new Promise(ok=>server.close(ok));rmSync(root,{recursive:true,force:true});}
});

}
