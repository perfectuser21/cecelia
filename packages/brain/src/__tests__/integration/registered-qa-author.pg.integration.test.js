import { registerWorkspaceAuthorScenarios } from './workspace-author-scenarios.js';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {privatePgConfig,verifyPrivatePg} from '../../../../../scripts/ci/private-pg-contract.mjs';
import { createRoutedTask } from '../../work-routing-store.js';
import { seedActiveF1 } from '../fixtures/work-routing-fixture.js';
import author from '../../../scripts/fleet-worker/qa-author-contract.cjs';
import { recordCodingQaFailure } from '../../lib/coding-qa-failure.js';
import { advanceRegisteredQaAuthor } from '../../lib/registered-qa-author.js';

vi.mock('../../execution-directory/registered-coding-repository.js',async original=>({
  ...await original(),readRegisteredBase:async repo=>({base_repo:repo,base_sha:'a'.repeat(40),base_ref:'refs/heads/main'}),
}));

const schema='registered_qa_author_'+randomUUID().replaceAll('-','');
let admin, pool;
beforeAll(async () => {
  const database=process.env.DB_NAME || 'cecelia_scratch';
  if (database!=='cecelia_scratch' && !(database==='cecelia_test' && process.env.CI==='true')) throw Error('仅限隔离测试库');
  const config={database,host:process.env.DB_HOST || '/tmp',user:process.env.DB_USER || process.env.USER,
    port:Number(process.env.DB_PORT || 5432),password:process.env.DB_PASSWORD || ''};
  admin=new pg.Client(config); await admin.connect();
  expect((await admin.query('SELECT current_database() AS name')).rows[0].name).toBe(database);
  if (process.env.CECELIA_PRIVATE_PG_OWNER) {
    pool=new pg.Pool(privatePgConfig());
    await verifyPrivatePg(pool);
  } else {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    pool=new pg.Pool({...config,options:`-c search_path=${schema}`});
    for (const table of ['tasks','work_routing_receipts','cecelia_events','initiative_runs','map_scope_repositories',
      'map_projection_runs','map_projection_nodes','map_manifest_versions','decisions']) {
      await pool.query(`CREATE TABLE ${table} (LIKE public.${table} INCLUDING ALL)`);
    }
  }
  await pool.query("INSERT INTO map_scope_repositories(scope_key,repo,adapter_key,adapter_config) VALUES('qa','zenithjoy-skills','git-v1',jsonb_build_object('source_repo','perfectuser21/zenithjoy-skills')) ON CONFLICT DO NOTHING");
  await seedActiveF1(pool,'qa','F1');
  await pool.query("INSERT INTO map_scope_repositories(scope_key,repo,adapter_key) VALUES('cecelia','cecelia','legacy-ledger-v1') ON CONFLICT DO NOTHING");
  await seedActiveF1(pool,'cecelia','F1');
});
afterAll(async () => {
  await pool?.end();
  if (admin) {if (!process.env.CECELIA_PRIVATE_PG_OWNER) await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.end();}
});

async function fixture() {
  const development=randomUUID(), repo='perfectuser21/zenithjoy-skills';
  const base='a'.repeat(40),head='b'.repeat(40),criteria=['读回应用实际配置'];
  const candidate={repo,base,head,pr:2,url:`https://github.com/${repo}/pull/2`};
  const created=await createRoutedTask(pool,{source:'api',source_id:development,title:'独立验收夹具 '+development,
    mutation_intent:'write',declared_change_kind:'new_capability',repo_hint:repo,map_scope_hint:['F1'],
    branch:'cp-qa-author-'+development, base_sha:base,metadata:{current_run_id:development},
    task:{executor_kind:'external-worker'}},[{repo:'zenithjoy-skills',aliases:[repo],managed_coding_repo:repo}]);
  const id=created.task_id;
  const result={coding_pathway_selection:{acceptance:criteria},ship_candidate:{task_id:id,pr_state:'OPEN',actor:'coder',
    merged:false,pr_number:2,pr_url:candidate.url,head_sha:head,repo}};
  const get=async()=> (await pool.query('SELECT * FROM tasks WHERE id=$1',[id])).rows[0];
  await pool.query("UPDATE tasks SET status='in_progress',claimed_by='coder',result=$2 WHERE id=$1",[id,result]);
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
  const {rows:[receipt]}=await pool.query('SELECT * FROM work_routing_receipts WHERE task_id=$1',[child[0].id]);
  expect(receipt).toMatchObject({id:child[0].payload.routing_receipt_id,source:'child',source_id:'poteto-qa-case-author:'+child[0].id,
    repo:'zenithjoy-skills',map_scope:['F1'],work_kind:'coding_review',pipeline:'code_review',canonical_task_type:'codex_test_gen',
    evidence:{owner:author.OWNER,parent_task_id:f.id,parent_routing_receipt_id:f.task.payload.routing_receipt_id,
      repo:f.candidate.repo,base:f.candidate.base,head:f.candidate.head,development_run_id:f.worker.development_run_id}});
  expect((await pool.query("SELECT 1 FROM cecelia_events WHERE event_type='work_routed' AND payload->>'task_id'=$1",[child[0].id])).rowCount).toBe(1);
  expect(runs.size).toBe(1);
  runs.set('case-author:0',{status:'exited',signal:null,exit_code:0,run_id:randomUUID()});
  await advanceRegisteredQaAuthor(input);
  const proof=(await pool.query('SELECT status,result FROM tasks WHERE id=$1',[child[0].id])).rows[0];
  expect(proof).toMatchObject({status:'completed',result:{actor:author.OWNER,evidence:{worker_receipt:{exit_code:0}}}});
  expect(calls.at(-1)).toMatchObject({action:'start',phase:'qa',candidate:{...f.candidate,retry:'1'}});
  expect(runs.size).toBe(2);
});

it('Cecelia 前台原单变基后按实际 QA 基线登记同一子单，并复验同一候选', async () => {
  const repo = 'perfectuser21/cecelia', pr = 37, base = 'd'.repeat(40), head = 'e'.repeat(40);
  const startingBase = 'a'.repeat(40);
  const sourceId = randomUUID();
  const criteria = ['读回应用实际配置'];
  const created = await createRoutedTask(pool, {
    source: 'api', source_id: sourceId, title: '前台独立验收夹具 ' + sourceId,
    mutation_intent: 'write', declared_change_kind: 'new_capability', repo_hint: repo, map_scope_hint: ['F1'],
    branch: 'cp-headed-qa-' + sourceId, base_sha: startingBase, metadata: { headed_manual: 'true', mode: 'headed' },
    task: { executor_kind: 'headed-session' },
  }, [{ repo: 'cecelia', aliases: [repo] }]);
  const id = created.task_id;
  const get = async () => (await pool.query('SELECT * FROM tasks WHERE id=$1', [id])).rows[0];
  const candidate = { repo, pr, base, head, url: `https://github.com/${repo}/pull/${pr}` };
  const result = {
    coding_pathway_selection: { acceptance: criteria },
    ship_candidate: { task_id: id, pr_state: 'OPEN', actor: 'headed-coder',
      merged: false, pr_number: pr, pr_url: candidate.url, head_sha: head, repo },
  };
  await pool.query("UPDATE tasks SET status='in_progress',claimed_by='headed-coder',result=$2 WHERE id=$1", [id, result]);
  await recordCodingQaFailure(pool, await get(), { ...candidate, retry: '25' }, {
    repo, development_run_id: null, run_id: randomUUID(), criteria_sha256: author.criteriaDigest(criteria),
    status: 'exited', exit_code: 78, signal: null,
  });
  const task = await get();
  expect(task.payload.base_sha).toBe(startingBase);
  const dispatch = vi.fn(async ({candidate: requested, action}) => requested.phase === 'case-author'
    ? { status: 'exited', exit_code: 0, signal: null, run_id: randomUUID() }
    : { status: action === 'inspect' ? 'not_found' : 'accepted' });
  const invoke = () => advanceRegisteredQaAuthor({pool, task, candidate, dispatch});
  await invoke();
  await invoke();

  const {rows: [child, duplicate]} = await pool.query('SELECT * FROM tasks WHERE parent_task_id=$1', [id]);
  expect(duplicate).toBeUndefined();
  expect(child).toMatchObject({
    status: 'completed', claimed_by: author.OWNER,
    payload: { registered_qa_author: { repo, base, head, development_run_id: null } },
  });
  expect(dispatch).toHaveBeenCalledWith({pool, task, candidate: { ...candidate, retry: '26' }, action: 'start'});
});

it('原单在查询后换头，拒绝旧补件并保持原单和开发 run',async()=>{
  const f=await fixture();
  const dispatch=()=>{throw Error('不允许派发');};
  await expect(advanceRegisteredQaAuthor({pool,task:f.task,candidate:{...f.candidate,head:'f'.repeat(40)},dispatch})).resolves.toBe(false);
  expect((await pool.query('SELECT id FROM tasks WHERE parent_task_id=$1',[f.id])).rowCount).toBe(0);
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

it('普通来源不能伪造独立作者路由；原单缺合法收据也不能登记子单',async()=>{
  const f=await fixture(),binding=author.authorBinding(f.task);
  const ordinary={source:'child',source_id:'poteto-qa-case-author:'+binding.author_task_id,mutation_intent:'read_only',
    title:'伪造',requested_task_type:'codex_test_gen',task:{status:'in_progress',parent_task_id:f.id}};
  for(const input of [ordinary,{...ordinary,source_id:randomUUID(),metadata:{registered_qa_author:binding}}]) {
    await expect(createRoutedTask(pool,input,[])).rejects.toThrow('registered_qa_author_authority_required');
  }
  const id=randomUUID(), legacy=structuredClone(f.task);
  delete legacy.payload.routing_receipt_id;
  legacy.result.ship_candidate.task_id=id;
  const {rows:[parent]}=await pool.query(`INSERT INTO tasks(id,title,task_type,status,claimed_by,executor_kind,payload,result)
    VALUES($1,$2,'codex_dev','in_progress',$3,'external-worker',$4,$5) RETURNING *`,[id,'未路由的旧任务 '+id,
    legacy.claimed_by,legacy.payload,legacy.result]);
  await expect(advanceRegisteredQaAuthor({pool,task:parent,candidate:f.candidate,dispatch:()=>{throw Error('不应派发');}}))
    .rejects.toThrow('route_violation');
  expect((await pool.query('SELECT id FROM tasks WHERE parent_task_id=$1',[id])).rowCount).toBe(0);
});

it('旧版失败必须经新版正式回读才获一次重新诊断，并发保持同一子单及固定运行身份',async()=>{
  const f=await fixture(), bound=author.authorBinding(f.task);
  const history={schema_version:'fleet-coding-qa-inspect/v1',status:'exited',phase:'case-author',exit_code:1,
    signal:null,repo:bound.repo,pr:bound.pr,base:bound.base,head:bound.head,task_id:f.id,author_task_id:bound.author_task_id,
    criteria_sha256:bound.criteria_sha256,failed_qa_run_id:bound.failed_qa_run_id,development_run_id:bound.development_run_id,
    machine_id:'us-mac-m4',run_id:author.authorRunId(f.task,bound,0),request_nonce:randomUUID()};
  let current=history;
  const calls=[];
  const invoke=()=>advanceRegisteredQaAuthor({pool,task:f.task,candidate:f.candidate,
    dispatch:async({action,candidate})=>{
      calls.push([action,candidate.author_attempt]);
      return candidate.author_attempt===0 ? current : {status:'running'};
    }});
  const read=async()=>(await pool.query('SELECT * FROM tasks WHERE id=$1',[bound.author_task_id])).rows[0];
  await invoke();
  expect((await read()).status).toBe('failed');
  current={...history,request_nonce:randomUUID()};
  await invoke();
  expect((await read()).status).toBe('failed');
  const known={...current,author_outcome:{stage:'launcher',category:'unclassified'}};
  current={...known,run_id:randomUUID()};
  await invoke();
  expect((await read()).status).toBe('failed');
  current=known;
  await Promise.all(Array.from({length:4},invoke));
  const recovered=await read();
  expect(recovered).toMatchObject({status:'in_progress',result:{qa_author_retry:{attempt:1},
    qa_author_legacy_recheck:{run_id:history.run_id},evidence:{worker_receipt:history}}});
  await invoke();
  expect(calls.at(-1)).toEqual(['inspect',1]);
});

it('基础设施失败超过两次正规接续后持久保存失败，重复轮询不会重新派单',async()=>{
  const f=await fixture();let t=1000;
  const seen=[];
  const invoke=()=>advanceRegisteredQaAuthor({pool,task:f.task,candidate:f.candidate,now:()=>t,
    dispatch:async({candidate})=>{
      seen.push(candidate.author_attempt);
      return {status:'exited',exit_code:75,signal:null,run_id:author.authorRunId(f.task,author.authorBinding(f.task),candidate.author_attempt)};
    }});
  for(let i=0;i<5;i++){await invoke();t+=300001;}
  expect(seen).toEqual([0,1,2]);
  const {rows:[child]}=await pool.query('SELECT * FROM tasks WHERE parent_task_id=$1',[f.id]);
  expect(child).toMatchObject({status:'failed',result:{qa_author_retry:{attempt:2},handoff:{verdict:'FAIL'}}});
});

it('复核驳回保持终态，每次可恢复的登记端失败在原作者子单保留固定诊断',async()=>{
  const f=await fixture();
  let now=1000;
  const attempts=[];
  const invoke=()=>advanceRegisteredQaAuthor({pool,task:f.task,candidate:f.candidate,now:()=>now,
    dispatch:async({candidate:{author_attempt:attempt}})=>{
      attempts.push(attempt);
      return {status:'exited',signal:null,run_id:author.authorRunId(f.task,author.authorBinding(f.task),attempt),
        ...(attempt===0 ? {exit_code:89,author_outcome:{stage:'registrar',category:'unavailable'}}
          : {exit_code:88,author_outcome:{stage:'review',category:'rejected'}})};
    }});
  const read=async()=>(await pool.query('SELECT status,result FROM tasks WHERE parent_task_id=$1',[f.id])).rows[0];
  await invoke();
  expect(await read()).toMatchObject({status:'in_progress',result:{qa_author_retry:{attempt:1,
    author_outcome:{stage:'registrar',category:'unavailable'}}}});
  now+=300001;
  await invoke();
  await invoke();
  expect(attempts).toEqual([0,1]);
  expect(await read()).toMatchObject({status:'failed',result:{evidence:{worker_receipt:{
    author_outcome:{stage:'review',category:'rejected'}}},handoff:{verdict:'FAIL'}}});
  await pool.query("UPDATE tasks SET result=jsonb_set(result,'{coding_pathway_qa_failure,run_id}',to_jsonb($2::text)) WHERE id=$1",[f.id,randomUUID()]);
  const dispatch=vi.fn(async()=>({status:'running'}));
  await advanceRegisteredQaAuthor({pool,task:await f.get(),candidate:f.candidate,dispatch});
  expect(dispatch).not.toHaveBeenCalled();
  expect((await read()).status).toBe('failed');

});

it('原负责人从同一父单读回首轮和终态签名判断，重启不能重复发起修订',async()=>{
  const {createHash}=await import('node:crypto');
  const {readRegisteredQaAuthorFeedback:read}=await import('../../lib/registered-qa-author.js');
  const f=await fixture(), binding=author.authorBinding(f.task);
  const run_id=author.authorRunId(f.task,binding,0);
  const pin={...binding,phase:'case-author',run_id};
  const first={round:0,kind:'repairable',reason:'weak_assertion',criteria_sha256:binding.criteria_sha256,
    binding_sha256:author.authorFeedbackBinding(pin),criterion_sha256:createHash('sha256').update(binding.criteria[0]).digest('hex'),
    proposal_sha256:'1'.repeat(64)};
  const second={...first,round:1,proposal_sha256:'2'.repeat(64),kind:'terminal',reason:'unrelated_scope'};
  let observed={...pin,status:'running',author_feedback:[first]};
  const dispatch=vi.fn(async()=>observed), step=()=>advanceRegisteredQaAuthor({pool,task:f.task,candidate:f.candidate,dispatch});
  await step();
  expect(await read(pool,f.id)).toMatchObject({task_id:f.id,head:binding.head,author_task_id:binding.author_task_id,
    feedback:[{criterion:binding.criteria[0],round:0,reason:'weak_assertion'}]});
  observed={...pin,status:'exited',exit_code:86,signal:null,author_outcome:author.authorOutcome(86,null,true),author_feedback:[first,second]};
  await Promise.all([step(),step()]);
  expect((await pool.query('SELECT status,result FROM tasks WHERE id=$1',[binding.author_task_id])).rows[0]).toMatchObject({status:'failed'});
  expect((await read(pool,f.id)).feedback.map(r=>r.kind)).toEqual(['repairable','terminal']);
  const calls=dispatch.mock.calls.length;
  await step();
  expect(dispatch).toHaveBeenCalledTimes(calls);
  await pool.query("UPDATE tasks SET result=jsonb_set(result,'{coding_pathway_qa_failure,run_id}',to_jsonb($2::text)) WHERE id=$1",[f.id,randomUUID()]);
  await advanceRegisteredQaAuthor({pool,task:await f.get(),candidate:f.candidate,dispatch});
  expect(dispatch).toHaveBeenCalledTimes(calls);
  expect((await read(pool,f.id)).run_id).toBe(run_id);
  await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,head_sha}',to_jsonb($2::text)) WHERE id=$1",[f.id,'c'.repeat(40)]);
  expect(await read(pool,f.id)).toBeNull();
});

it.each([87,88])('复核退出 %i 后只恢复经同一 Worker 确认的无效响应，保留原单和失败记录',async code=>{
  const {createHash}=await import('node:crypto');
  const f=await fixture(), binding=author.authorBinding(f.task);
  const {criteria,...identity}=binding;
  const receipt=attempt=>{
    const pin={...identity,phase:'case-author',run_id:author.authorRunId(f.task,binding,attempt)};
    const feedback={round:0,kind:'repairable',reason:'wrong_entrypoint',criteria_sha256:binding.criteria_sha256,
      binding_sha256:author.authorFeedbackBinding(pin),criterion_sha256:createHash('sha256').update(criteria[0]).digest('hex'),
      proposal_sha256:'2'.repeat(64)};
    return {...pin,schema_version:'fleet-coding-qa-inspect/v1',machine_id:'us-mac-m4',request_nonce:randomUUID(),
      status:'exited',signal:null,exit_code:code,author_outcome:author.authorOutcome(code,null,true),author_feedback:[feedback]};
  };
  const original=receipt(0), calls=[];
  let current=original;
  const step=()=>advanceRegisteredQaAuthor({pool,task:f.task,candidate:f.candidate,dispatch:async({action,candidate})=>{
    calls.push([action,candidate.author_attempt]);
    return current;
  }});
  const read=async()=>(await pool.query('SELECT * FROM tasks WHERE id=$1',[binding.author_task_id])).rows[0];
  await step();
  const failed=await read();
  expect(failed.status).toBe('failed');
  current={...original,run_id:randomUUID()};
  await step();
  expect((await read()).status).toBe('failed');
  current={...original,request_nonce:randomUUID()};
  await step();
  if(code===88){
    expect((await read()).status).toBe('failed');
    expect(calls).toEqual([['inspect',0]]);
    return;
  }
  expect(await read()).toMatchObject({status:'in_progress',result:{
    qa_author_retry:{attempt:1},qa_author_review_recovery:{worker_receipt:original,handoff:failed.result.handoff},
  }});
  current={status:'not_found'};
  await step();
  expect(calls.slice(-2)).toEqual([['inspect',1],['start',1]]);
  expect((await read()).result.qa_author_review_recovery.worker_receipt).toEqual(original);
  current=receipt(1);
  expect(current.run_id).not.toBe(original.run_id);
  await step();
  expect(calls.at(-1)).toEqual(['inspect',1]);
  expect((await read()).status).toBe('failed');
  const count=calls.length;
  await step();
  expect(calls).toHaveLength(count);
  expect((await read()).result.qa_author_review_recovery.worker_receipt).toEqual(original);
});

it('启动误退队且保留领取的补测只查询原运行，不重建、不重发，不恢复已释放的单',async()=>{
  const f=await fixture();
  const calls=[];
  const input={pool,task:f.task,candidate:f.candidate,dispatch:async({action,candidate})=>{
    calls.push({action,candidate});
    return {status:'running'};
  }};
  await advanceRegisteredQaAuthor(input);
  const binding=author.authorBinding(f.task);
  const queued=await pool.query(`UPDATE tasks SET status='queued',
    payload=payload || '{"watchdog_retry_count":0}'::jsonb WHERE id=$1 RETURNING *`,[binding.author_task_id]);
  expect(queued.rows[0].claimed_by).toBe(author.OWNER);
  await advanceRegisteredQaAuthor(input);
  const read=async()=> (await pool.query('SELECT * FROM tasks WHERE parent_task_id=$1',[f.id])).rows;
  expect(await read()).toMatchObject([{status:'in_progress',claimed_by:author.OWNER,
    id:binding.author_task_id,payload:queued.rows[0].payload}]);
  expect(calls).toEqual([{action:'inspect',candidate:calls[0].candidate},calls[0]]);
  await pool.query("UPDATE tasks SET status='queued',claimed_by=NULL,claimed_at=NULL WHERE id=$1",[binding.author_task_id]);
  await advanceRegisteredQaAuthor(input).catch(error=>expect(error.message).toContain('receipt_mismatch'));
  expect(await read()).toMatchObject([{status:'queued',claimed_by:null}]);
  expect(calls).toHaveLength(2);
});

it('误退队后原运行暂时查不到，后续轮询仍只查同一运行，不能重新启动',async()=>{
  const f=await fixture();
  const calls=[];
  const input={pool,task:f.task,candidate:f.candidate,dispatch:async({action,candidate})=>{
    calls.push({action,candidate});
    return {status:calls.length===1?'running':'not_found'};
  }};
  await advanceRegisteredQaAuthor(input);
  await pool.query(`UPDATE tasks SET status='queued',payload=payload || '{"watchdog_retry_count":0}'::jsonb
    WHERE id=$1`,[author.authorBinding(f.task).author_task_id]);
  for(let i=0;i<2;i++) await advanceRegisteredQaAuthor(input);
  expect(calls.map(c=>c.action)).toEqual(['inspect','inspect','inspect']);
  expect(calls.every(c=>c.candidate.author_attempt===0)).toBe(true);
});

it.each([[88,'review'],[90,'registrar']])('合并门仅报告当前补件的拒绝阶段 %i',async(exit_code,stage)=>{
  const {default:express}=await import('express');
  const {default:request}=await import('supertest');
  const {createCodingMergeGateRouter}=await import('../../routes/coding-merge-gate.js');
  const {codingStageReceipt}=await import('../../routes/__tests__/helpers/coding-pathway-receipt.js');
  const {investigationRevision}=await import('../../lib/coding-investigation-contract.js');
  const repo=author.CECELIA_REPO, source=randomUUID(), base='d'.repeat(40);
  const {task_id:id}=await createRoutedTask(pool,{
    source:'api',source_id:source,title:'补件拒绝 '+source,mutation_intent:'write',
    declared_change_kind:'new_capability',repo_hint:repo,map_scope_hint:['F1'],
    branch:'cp-rejection-'+source,base_sha:base,metadata:{headed_manual:'true',mode:'headed'},
    task:{executor_kind:'headed-session'},
  },[{repo:'cecelia',aliases:[repo]}]);
  const result=codingStageReceipt(id);
  const {pr_number:pr,pr_url:url,head_sha:head,actor}=result.ship_candidate;
  result.coding_pathway_selection.source_revision=investigationRevision;
  result.coding_pathway_stage_verification.source_revision=investigationRevision;
  const candidate={repo,pr,base,head,url}, failed_qa_run_id=randomUUID();
  const get=async()=>(await pool.query('SELECT * FROM tasks WHERE id=$1',[id])).rows[0];
  const token=randomUUID();
  vi.stubEnv('CECELIA_INTERNAL_TOKEN',token);
  try {
    await pool.query("UPDATE tasks SET status='in_progress',claimed_by=$3,result=$2 WHERE id=$1",[id,result,actor]);
    await recordCodingQaFailure(pool,await get(),candidate,{status:'exited',exit_code:78,signal:null,repo,
      development_run_id:null,run_id:failed_qa_run_id,criteria_sha256:author.criteriaDigest(result.coding_pathway_selection.acceptance)});
    const task=await get(), binding=author.authorBinding(task);
    const app=express().use(createCodingMergeGateRouter({pool}));
    const query={repo,pr,head,base,task_id:id,failed_qa_run_id};
    const read=async(extra={})=>(await request(app).get('/candidate/independent').query({...query,...extra})
      .set('Authorization','Bearer '+token).expect(409)).body;
    const blocked={verdict:'blocked',code:'CODING_MERGE_INDEPENDENT_UNVERIFIED'};
    const observed={...binding,schema_version:'fleet-coding-qa-inspect/v1',phase:'case-author',
      run_id:author.authorRunId(task,binding,0),status:'running'};
    const advance=()=>advanceRegisteredQaAuthor({pool,task,candidate,dispatch:async()=>observed});
    await advance();
    expect(await read()).toEqual(blocked);
    Object.assign(observed,{status:'exited',exit_code,signal:null,author_outcome:author.authorOutcome(exit_code,null,true)});
    await advance();
    expect(await read({failed_qa_run_id:randomUUID()})).toEqual(blocked);
    expect(await read({base:'c'.repeat(40)})).toEqual(blocked);
    const accepted={...blocked,author_rejection:{stage,run_id:failed_qa_run_id}};
    expect(await read()).toEqual(accepted);
    const setActor=actor=>pool.query("UPDATE tasks SET result=jsonb_set(result,'{actor}',to_jsonb($2::text)) WHERE id=$1",
      [binding.author_task_id,actor]);
    await setActor('wrong-owner');
    expect(await read()).toEqual(blocked);
    await setActor(author.OWNER);
    expect(await read()).toEqual(accepted);
    await pool.query("UPDATE tasks SET result=jsonb_set(result,'{evidence,worker_receipt,run_id}',to_jsonb($2::text)) WHERE id=$1",
      [binding.author_task_id,randomUUID()]);
    expect(await read()).toEqual(blocked);
  } finally {
    vi.unstubAllEnvs();
    await pool.query("UPDATE tasks SET status='cancelled' WHERE id=$1",[id]);
  }
});

registerWorkspaceAuthorScenarios(() => pool);
