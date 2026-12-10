import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import author from '../../../scripts/fleet-worker/qa-author-contract.cjs';
import { recordCodingQaFailure } from '../../lib/coding-qa-failure.js';
import { advanceRegisteredQaAuthor } from '../../lib/registered-qa-author.js';

const schema='registered_qa_author_'+randomUUID().replaceAll('-','');
let admin, pool;
beforeAll(async () => {
  const database=process.env.DB_NAME || 'cecelia_scratch';
  if (database!=='cecelia_scratch' && !(database==='cecelia_test' && process.env.CI==='true')) throw Error('仅限隔离测试库');
  const config={database,host:process.env.DB_HOST || '/tmp',user:process.env.DB_USER || process.env.USER,
    port:Number(process.env.DB_PORT || 5432),password:process.env.DB_PASSWORD || ''};
  admin=new pg.Client(config); await admin.connect();
  expect((await admin.query('SELECT current_database() AS name')).rows[0].name).toBe(database);
  await admin.query(`CREATE SCHEMA "${schema}"`);
  pool=new pg.Pool({...config,options:`-c search_path=${schema}`});
  await pool.query(`CREATE TABLE tasks (id uuid PRIMARY KEY,parent_task_id uuid REFERENCES tasks(id),project_id uuid, goal_id uuid,
    title text,description text,task_type text,status text,priority text,claimed_by text,claimed_at timestamptz,
    started_at timestamptz,completed_at timestamptz,updated_at timestamptz,executor_kind text,payload jsonb,result jsonb)`);
  await pool.query(`CREATE UNIQUE INDEX idx_tasks_dedup_active ON tasks(title,
    COALESCE(goal_id,'00000000-0000-0000-0000-000000000000'),COALESCE(project_id,'00000000-0000-0000-0000-000000000000'))
    WHERE status IN ('queued','in_progress') AND COALESCE(payload->>'dedup_by_notion_page','false') <> 'true'`);
});
afterAll(async () => {
  await pool?.end();
  if (admin) {await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end();}
});

async function fixture() {
  const id=randomUUID(),development=randomUUID(), repo='perfectuser21/zenithjoy-skills';
  const base='a'.repeat(40),head='b'.repeat(40),criteria=['读回应用实际配置'];
  const candidate={repo,base,head,pr:2,url:`https://github.com/${repo}/pull/2`};
  const payload={registered_coding:true,work_kind:'coding_mutation',current_run_id:development,
    base_repo:repo,repo:'zenithjoy-skills',base_sha:base,base_ref:'refs/heads/main'};
  const result={coding_pathway_selection:{acceptance:criteria},ship_candidate:{task_id:id,pr_state:'OPEN',actor:'coder',
    merged:false,pr_number:2,pr_url:candidate.url,head_sha:head,repo}};
  const get=async()=> (await pool.query('SELECT * FROM tasks WHERE id=$1',[id])).rows[0];
  await pool.query(`INSERT INTO tasks(id,task_type,status,priority,claimed_by,executor_kind,payload,result)
    VALUES($1,'codex_dev','in_progress','P1','coder','external-worker',$2,$3)`,[id,payload,result]);
  const worker={repo,development_run_id:development,run_id:randomUUID(),criteria_sha256:author.criteriaDigest(criteria),
    status:'exited',exit_code:78};
  await recordCodingQaFailure(pool,await get(),candidate,worker);
  return {id,get,candidate,worker,task:await get()};
}

it('同一签名缺项并发只入一张子单、一次作者运行，受控登记后复验同一候选',async()=>{
  const f=await fixture(), runs=new Map(), calls=[];
  const dispatch=async({candidate,action})=>{
    const phase=candidate.phase || 'qa';
    const identity=phase+':'+(candidate.retry || '0');
    calls.push({phase,action,candidate});
    if(action==='start' && !runs.has(identity)) runs.set(identity,{status:'running'});
    return runs.get(identity) || {status:'not_found'};
  };
  const input={pool,task:f.task,candidate:f.candidate,dispatch};
  await Promise.all(Array.from({length:6},()=>advanceRegisteredQaAuthor(input)));
  const child=(await pool.query('SELECT * FROM tasks WHERE parent_task_id=$1',[f.id])).rows;
  expect(child).toHaveLength(1);
  expect(child[0]).toMatchObject({id:author.authorBinding(f.task).author_task_id,status:'in_progress',
    task_type:'codex_test_gen',claimed_by:author.OWNER,payload:{registered_qa_author:author.authorBinding(f.task)}});
  expect(runs.size).toBe(1);
  runs.set('case-author:0',{status:'exited',signal:null,exit_code:0,run_id:randomUUID()});
  await advanceRegisteredQaAuthor(input);
  const proof=(await pool.query('SELECT status,result FROM tasks WHERE id=$1',[child[0].id])).rows[0];
  expect(proof).toMatchObject({status:'completed',result:{actor:author.OWNER,evidence:{worker_receipt:{exit_code:0}}}});
  expect(calls.at(-1)).toMatchObject({action:'start',phase:'qa',candidate:{...f.candidate,retry:'1'}});
  expect(runs.size).toBe(2);
});

it('原单在查询后换头，拒绝旧补件并保持原单和开发 run',async()=>{
  const f=await fixture();
  await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,head_sha}',to_jsonb($2::text)) WHERE id=$1",[f.id,'c'.repeat(40)]);
  const advanced=await advanceRegisteredQaAuthor({pool,task:f.task,candidate:f.candidate,dispatch:()=>{throw Error('不允许派发');}});
  expect(advanced).toBe(false);
  expect((await pool.query('SELECT id FROM tasks WHERE parent_task_id=$1',[f.id])).rowCount).toBe(0);
  expect((await f.get()).payload.current_run_id).toBe(f.worker.development_run_id);
});

it('已有作者单的父单换头后，旧观察也不能重新派发', async()=>{
  const f=await fixture();
  await advanceRegisteredQaAuthor({pool,task:f.task,candidate:f.candidate,dispatch:async()=>({status:'running'})});
  await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,head_sha}',to_jsonb($2::text)) WHERE id=$1",[f.id,'c'.repeat(40)]);
  const dispatch=()=>{throw Error('不允许派发');};
  await expect(advanceRegisteredQaAuthor({pool,task:f.task,candidate:f.candidate,dispatch})).resolves.toBe(false);
});

it('登记端忙时保存原子单的退避时间，更换独立运行后继续同一补件',async()=>{
  const f=await fixture(), attempts=[], run=randomUUID();
  let clock=1000, approved=false;
  const dispatch=async({candidate})=>{
    attempts.push(candidate.author_attempt);
    if (candidate.phase===undefined) return {status:'running'};
    if (approved && candidate.author_attempt===1) return {status:'exited',signal:null,exit_code:0,run_id:randomUUID()};
    return candidate.author_attempt===0?{status:'exited',signal:null,exit_code:75,run_id:run}:{status:'running'};
  };
  const input={pool,task:f.task,candidate:f.candidate,dispatch,now:()=>clock};
  await advanceRegisteredQaAuthor(input);
  await advanceRegisteredQaAuthor(input);
  expect(attempts).toEqual([0]);
  clock+=16000;
  await advanceRegisteredQaAuthor(input);
  expect(attempts).toEqual([0,1]);
  const {rows}=await pool.query('SELECT status,result FROM tasks WHERE parent_task_id=$1',[f.id]);
  expect(rows).toEqual([{status:'in_progress',result:{qa_author_retry:{attempt:1,next_at:16000,run_id:run,exit_code:75}}}]);
  approved=true;
  await advanceRegisteredQaAuthor(input);
  await advanceRegisteredQaAuthor(input);
  expect(attempts.slice(-4)).toEqual([1,undefined,1,undefined]);
});

it('同一 PR 替换候选自动保留历史、释放旧补件并只派新候选；旧候选回归能续原子单',async()=>{
  const f=await fixture(), dispatch=async()=>({status:'running'});
  const go=task=>advanceRegisteredQaAuthor({pool,task,candidate:{...f.candidate,head:task.result.ship_candidate.head_sha},dispatch});
  const child=async id=>(await pool.query('SELECT * FROM tasks WHERE id=$1',[id])).rows[0];
  const move=async head=>{
    await pool.query("UPDATE tasks SET result=jsonb_set(jsonb_set(result,'{ship_candidate,head_sha}',to_jsonb($2::text)),'{coding_pathway_qa_failure,head}',to_jsonb($2::text)) WHERE id=$1",[f.id,head]);
    return f.get();
  };
  await go(f.task);
  const first=author.authorBinding(f.task).author_task_id;
  const second=await move('c'.repeat(40)), secondId=author.authorBinding(second).author_task_id;
  await go(second);
  expect(await child(first)).toMatchObject({status:'cancelled',result:{qa_author_superseded:{head:'c'.repeat(40)}}});
  expect(await child(secondId)).toMatchObject({status:'in_progress'});
  expect((await child(secondId)).title).toContain(secondId);
  await go(await move(f.candidate.head));
  expect(await child(first)).toMatchObject({status:'in_progress',result:{qa_author_retry:{attempt:1}}});
  expect(await child(secondId)).toMatchObject({status:'cancelled'});
  expect((await pool.query('SELECT id FROM tasks WHERE parent_task_id=$1',[f.id])).rows).toHaveLength(2);
});
