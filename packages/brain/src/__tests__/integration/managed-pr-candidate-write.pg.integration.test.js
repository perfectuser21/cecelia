import express from 'express';
import request from 'supertest';
import {beforeAll,afterAll,it,expect,vi} from 'vitest';
import {createResumePgFixture} from './managed-workspace-resume-fixture.js';
const state=vi.hoisted(()=>({pool:null,remote:null,wait:null,enter:null,ancestor:false,running:true}));
vi.mock('../../db.js',()=>({default:{query:(...x)=>state.pool.query(...x),connect:(...x)=>state.pool.connect(...x)}}));
vi.mock('../../lib/managed-workspace-resume-authority.js',()=>({hasWorkspaceResumeAuthority:async()=>true}));
vi.mock('../../lib/managed-pr-resume-github.js',async original=>({...await original(),readManagedPrResumeGithub:async(_input,options)=>{state.enter?.();if(state.wait)await state.wait;return {...structuredClone(state.remote),...(options?.includePrBase?{pr_base_sha:state.remote.pr_base_sha??state.remote.main}:{})};}}));
vi.mock('../../lib/managed-pr-update-github.js',async original=>({...await original(),isManagedPrUpdateAncestor:async()=>state.ancestor}));
vi.mock('../../execution-directory/coding-worker.js',async original=>({...await original(),inspectManagedCodingRun:async identity=>({...identity,schema_version:'fleet-coding-inspect/v1',status:state.running?'running':'exited'})}));
const ctx=createResumePgFixture();let pool,app;
beforeAll(async()=>{await ctx.setup();pool=state.pool=ctx.getPool();await pool.query('ALTER TABLE task_leases ADD COLUMN release_reason text');app=express();app.use(express.json());
 const {registerTaskStatusRoutes}=await import('../../routes/tasks-status.js');registerTaskStatusRoutes(app);});
afterAll(()=>ctx.teardown());
it('没有 PR 续接预约的普通任务保留原候选写入语义',async()=>{
 const f=await ctx.fixture();await pool.query("UPDATE tasks SET status='in_progress',blocked_reason=NULL WHERE id=$1",[f.input.task_id]);
 const candidate={schema_version:1,stage:'candidate',task_id:f.input.task_id,actor:f.input.claimer,current_run_id:f.input.run_id,
  repo:f.identity.repo,pr_number:42,pr_url:`https://github.com/${f.identity.repo}/pull/42`,head_sha:'4'.repeat(40),pr_state:'OPEN',merged:false};
 const response=await request(app).patch(`/tasks/${f.input.task_id}`).send({result:{ship_candidate:candidate}});
 expect(response.status,JSON.stringify(response.body)).toBe(200);
});
it('真实 PATCH 在受保护预约下登记并拒绝运行身份、HEAD 与停止漂移',async()=>{
 const f=await ctx.prFixture();const {activateManagedWorkspaceResume}=await import('../../lib/managed-workspace-resume.js');
 const launched=await activateManagedWorkspaceResume({pool,input:f.input},f.options);state.remote=f.snapshot;
 const candidate={schema_version:1,stage:'candidate',task_id:f.input.task_id,actor:f.input.claimer,current_run_id:launched.run_id,
  repo:f.snapshot.repo,pr_number:f.snapshot.number,pr_url:f.snapshot.url,head_sha:f.snapshot.head,pr_state:'OPEN',merged:false};
 const patch=value=>request(app).patch(`/tasks/${f.input.task_id}`).send({result:{ship_candidate:value}});
 await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{manifest,schema_version}',to_jsonb('unknown'::text)) WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id]);
 expect((await patch(candidate)).status).toBe(409);
 await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{manifest,schema_version}',to_jsonb('managed-workspace-resume/v2'::text)) WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id]);
 expect((await patch({...candidate,current_run_id:f.input.run_id})).status).toBe(409);
 expect((await patch({...candidate,head_sha:'4'.repeat(40)})).status).toBe(409);
 expect((await patch({...candidate,pr_number:123})).status).toBe(409);
 await pool.query("UPDATE tasks SET claimed_at=claimed_at+interval '1 microsecond' WHERE id=$1",[f.input.task_id]);
 expect((await patch(candidate)).status).toBe(409);
 await pool.query('UPDATE tasks SET claimed_at=$2::timestamptz WHERE id=$1',[f.input.task_id,f.input.claim_epoch]);
 const ok=await patch(candidate);expect(ok.status,JSON.stringify(ok.body)).toBe(200);
 const proof={...candidate,facts:['验证通过'],evidence:[{path:'/fixture/result',command:'npm test',result:'PASS',sha256:'8'.repeat(64)}],dod_evidence:{'原用例通过':'8'.repeat(64)}};
 const recorded=await patch(proof);expect(recorded.status,JSON.stringify(recorded.body)).toBe(200);
 expect((await patch({...proof,evidence:[],dod_evidence:{}})).status).toBe(422);
 expect((await pool.query('SELECT result FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].result.ship_candidate).toEqual(proof);
 const {registerTaskReadRoutes}=await import('../../routes/task-read-routes.js');const router=express.Router();registerTaskReadRoutes(router,pool);app.use('/api/brain/tasks',router);
 const capability=()=>request(app).get(`/api/brain/tasks/${f.input.task_id}/managed-pr-candidate-capability`).query({run_id:launched.run_id});
 expect((await capability()).body).toMatchObject({schema_version:'managed-candidate-patch/v1',task_id:f.input.task_id,run_id:launched.run_id,claimed_by:f.input.claimer,claim_epoch:f.input.claim_epoch,candidate:{head_sha:candidate.head_sha,main_sha:f.snapshot.main}});
 await pool.query("INSERT INTO task_events(task_id,event_type) VALUES($1,'owner_stop')",[f.input.task_id]);
 expect((await patch(proof)).status).toBe(409);
 expect((await capability()).status).toBe(409);
});
it('HTTP 断开后提交可只读确认，伪造内容与旧 HEAD 回退不获确认',async()=>{
 const f=await ctx.prFixture();const {activateManagedWorkspaceResume}=await import('../../lib/managed-workspace-resume.js');
 const launched=await activateManagedWorkspaceResume({pool,input:f.input},f.options);state.remote=f.snapshot;
 const candidate={schema_version:1,stage:'candidate',task_id:f.input.task_id,actor:f.input.claimer,current_run_id:launched.run_id,
  repo:f.snapshot.repo,pr_number:f.snapshot.number,pr_url:f.snapshot.url,head_sha:f.snapshot.head,pr_state:'OPEN',merged:false};
 const http=await import('node:http');const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 let resume,entered;state.wait=new Promise(resolve=>{resume=resolve;});const ready=new Promise(resolve=>{entered=resolve;});state.enter=entered;
 try {
  const body=JSON.stringify({result:{ship_candidate:candidate}});
  const req=http.request({hostname:'127.0.0.1',port:server.address().port,path:`/tasks/${f.input.task_id}`,method:'PATCH',headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)}});
  req.on('error',()=>{});req.end(body);await ready;req.destroy();resume();state.wait=null;state.enter=null;
  let stored;for(let i=0;i<100;i++){stored=(await pool.query('SELECT result FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].result.ship_candidate;if(stored)break;await new Promise(resolve=>setTimeout(resolve,10));}
  expect(stored).toEqual(candidate);
  const {readManagedPrCandidateCapability}=await import('../../lib/managed-pr-candidate-write.js');
  expect((await readManagedPrCandidateCapability(pool,f.input.task_id,launched.run_id,{checkAuthority:async()=>true})).candidate.head_sha).toBe(candidate.head_sha);
  const prior={...candidate,head_sha:'4'.repeat(40)};await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate}',$2) WHERE id=$1",[f.input.task_id,prior]);
  expect((await readManagedPrCandidateCapability(pool,f.input.task_id,launched.run_id,{checkAuthority:async()=>true})).candidate).toBeNull();
  const replay=await request(app).patch(`/tasks/${f.input.task_id}`).send({result:{ship_candidate:candidate}});expect(replay.status).toBe(409);
 } finally {resume();state.wait=null;state.enter=null;await new Promise(resolve=>server.close(resolve));}
});
it('已登记候选仅允许经真实比较证明的前进 HEAD',async()=>{
 const f=await ctx.prFixture();const {activateManagedWorkspaceResume}=await import('../../lib/managed-workspace-resume.js');
 const launched=await activateManagedWorkspaceResume({pool,input:f.input},f.options);state.remote=f.snapshot;state.ancestor=false;
 const candidate={schema_version:1,stage:'candidate',task_id:f.input.task_id,actor:f.input.claimer,current_run_id:launched.run_id,
  repo:f.snapshot.repo,pr_number:f.snapshot.number,pr_url:f.snapshot.url,head_sha:f.snapshot.head,pr_state:'OPEN',merged:false};
 const patch=value=>request(app).patch(`/tasks/${f.input.task_id}`).send({result:{ship_candidate:value}});
 expect((await patch(candidate)).status).toBe(200);
 const next={...candidate,head_sha:'4'.repeat(40)};state.remote={...f.snapshot,head:next.head_sha};
 expect((await patch(next)).status).toBe(409);
 state.ancestor=true;expect((await patch(next)).status).toBe(200);
 state.ancestor=false;state.remote=f.snapshot;expect((await patch(candidate)).status).toBe(409);
 expect((await pool.query('SELECT result FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].result.ship_candidate.head_sha).toBe(next.head_sha);
});
it('真实租约释放与候选写串行，释放后不能重放候选',async()=>{
 const f=await ctx.prFixture();const {activateManagedWorkspaceResume}=await import('../../lib/managed-workspace-resume.js');
 const launched=await activateManagedWorkspaceResume({pool,input:f.input},f.options);state.remote=f.snapshot;
 await pool.query("INSERT INTO task_leases(task_id,claimer,claimed_at,source,lease_until) VALUES($1,$2,$3,'claim',now()+interval '1 hour')",[f.input.task_id,f.input.claimer,f.input.claim_epoch]);
 const candidate={schema_version:1,stage:'candidate',task_id:f.input.task_id,actor:f.input.claimer,current_run_id:launched.run_id,
  repo:f.snapshot.repo,pr_number:f.snapshot.number,pr_url:f.snapshot.url,head_sha:f.snapshot.head,pr_state:'OPEN',merged:false};
 let resume;state.wait=new Promise(resolve=>{resume=resolve;});
 try {
  const patch=()=>request(app).patch(`/tasks/${f.input.task_id}`).send({result:{ship_candidate:candidate}}).then(x=>x);
  const writing=patch();let locked=false;
  for(let i=0;i<50&&!locked;i++) {const rows=await pool.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND granted AND mode='ExclusiveLock'");locked=rows.rowCount>0;if(!locked)await new Promise(resolve=>setTimeout(resolve,10));}
  expect(locked).toBe(true);
  const {releaseTaskLease}=await import('../../lib/task-lease.js');
  const release=releaseTaskLease(pool,{taskId:f.input.task_id,claimer:f.input.claimer,claimEpoch:f.input.claim_epoch,reason:'test'});
  let waiting=false;for(let i=0;i<50&&!waiting;i++){const rows=await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'");waiting=rows.rowCount>0;if(!waiting)await new Promise(resolve=>setTimeout(resolve,10));}
  expect(waiting).toBe(true);resume();state.wait=null;expect((await writing).status).toBe(200);expect((await release).released).toBe(true);
  expect((await patch()).status).toBe(409);
 } finally {resume();state.wait=null;}
});
it('真实停止入口先取得锁时，并发候选写在停止提交后拒绝',async()=>{
 const f=await ctx.prFixture();const {activateManagedWorkspaceResume}=await import('../../lib/managed-workspace-resume.js');
 const launched=await activateManagedWorkspaceResume({pool,input:f.input},f.options);state.remote=f.snapshot;
 const candidate={schema_version:1,stage:'candidate',task_id:f.input.task_id,actor:f.input.claimer,current_run_id:launched.run_id,
  repo:f.snapshot.repo,pr_number:f.snapshot.number,pr_url:f.snapshot.url,head_sha:f.snapshot.head,pr_state:'OPEN',merged:false};
 const {recordProjectionCommand}=await import('../../projection/commands.js');const db=await pool.connect();
 try {
  await db.query('BEGIN');await recordProjectionCommand(db,{target:'notion',externalId:'stop',entityId:f.input.task_id,commandType:'cancel_requested'});
  const pending=request(app).patch(`/tasks/${f.input.task_id}`).send({result:{ship_candidate:candidate}}).then(x=>x);
  let waiting=false;
  for(let i=0;i<50&&!waiting;i++){
   const rows=await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>$1",[db.processID]);
   waiting=rows.rowCount>0;if(!waiting)await new Promise(resolve=>setTimeout(resolve,10));
  }
  expect(waiting).toBe(true);await db.query('COMMIT');expect((await pending).status).toBe(409);
  expect((await pool.query('SELECT result FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].result.ship_candidate).toBeUndefined();
 } finally {await db.query('ROLLBACK');db.release();}
});

it('受管原运行只读核实唯一开放候选，拒绝跨运行、身份变化和停止请求', async () => {
  const { input, identity } = await ctx.fixture();
  const { task_id: id, run_id: run } = input;
  const scope = {status:'serial', resolver:'director-exact-scope-v1', gap:'request_binding_missing', map_node:'F1'};
  await pool.query(`UPDATE tasks SET status='in_progress',blocked_reason=NULL,
    payload=jsonb_set(payload,'{director_coding_scope}',$2) WHERE id=$1`, [id,scope]);
  await pool.query("UPDATE task_runs SET status='running',ended_at=NULL,result=NULL,error_message=NULL WHERE task_id=$1",[id]);
  await pool.query("DELETE FROM task_events WHERE task_id=$1",[id]);
  const base='a'.repeat(40), head='c'.repeat(40), repo=identity.repo;
  const pr={number:42,state:'open',draft:false,html_url:'https://github.com/'+repo+'/pull/42',changed_files:1,
    head:{ref:identity.branch,sha:head,repo:{full_name:repo}},base:{ref:'main',sha:base,repo:{full_name:repo}}};
  let stop=false;
  const fetchFn=vi.fn(async url=>{
    const path=url.pathname;
    if(stop) await pool.query("UPDATE tasks SET payload=payload||'{\"owner_hold\":true}'::jsonb WHERE id=$1",[id]);
    const data=path.endsWith('/pulls')?[pr]:path.endsWith('/pulls/42')?pr:
      path.endsWith('/branches/main')?{commit:{sha:base}}:path.includes('/git/ref/')?{object:{sha:head}}:
      path.endsWith('/compare/'+base+'...'+head)?{base_commit:{sha:base},merge_base_commit:{sha:base},status:'ahead'}:null;
    if (!data) throw Error('Unexpected URL');
    return Response.json(data);
  });
  const {registerTaskReadRoutes}=await import('../../routes/task-read-routes.js');
  const router=express.Router();
  registerTaskReadRoutes(router,pool,{managedPrCandidateOptions:{tokenFn:async()=>'fixture-only',fetchFn}});
  const read=run_id=>request(express().use('/tasks',router)).get('/tasks/'+id+'/managed-pr-observation').query({run_id});
  expect((await read(input.authority_id)).status).toBe(409);
  expect(fetchFn).not.toHaveBeenCalled();
  const response=await read(run);
  expect(response.status).toBe(200);
  expect(response.body).toEqual({task_id:id,run_id:run,actor:input.claimer,repo,branch:identity.branch,
    pr_number:42,pr_url:pr.html_url,head_sha:head,base_sha:base,pr_state:'OPEN'});
  expect(response.headers['cache-control']).toBe('no-store');
  fetchFn.mockRejectedValueOnce(Error('private-fixture-secret'));
  const denied=await read(run);
  expect(denied.status).toBe(409);
  expect(denied.body).toEqual({error:'managed_pr_observation_unconfirmed'});
  state.running=false;
  expect((await read(run)).status).toBe(409);
  state.running=true;
  pr.base.sha='e'.repeat(40);
  expect((await read(run)).status).toBe(409);
  pr.base.sha=base;
  pr.head.repo.full_name='other/fork';
  expect((await read(run)).status).toBe(409);
  pr.head.repo.full_name=repo;
  stop=true;
  expect((await read(run)).status).toBe(409);
  expect((await pool.query('SELECT result FROM tasks WHERE id=$1',[id])).rows[0].result.ship_candidate).toBeUndefined();
});

it.each([true,false])('首次观察退出保留历史并通过原独验接续，存在早期拒绝 %s',async rejected=>{
 const {checkInitialExit}=await import('./initial-observation-cases.js');
 await checkInitialExit(ctx,rejected);
});

it('首轮宿主观察仅展示当前运行冻结候选，拒绝漂移或退出',async()=>{
 const {checkInitialExit}=await import('./initial-observation-cases.js');
 const {registerTaskReadRoutes}=await import('../../routes/task-read-routes.js');
 const router=express.Router();registerTaskReadRoutes(router,pool);
 await checkInitialExit(ctx,false,async(f,c)=>{
  const {task_id:id,run_id:run}=f.input;
  await pool.query("UPDATE task_runs SET result=NULL WHERE task_id=$1",[id]);
  await pool.query("DELETE FROM task_events WHERE task_id=$1",[id]);
  state.remote=f.snapshot;state.running=true;
  const read=run_id=>request(express().use('/tasks',router)).get('/tasks/'+id+'/managed-pr-watch').query({run_id});
  expect((await read(run)).status).toBe(200);
  const {body}=await read(run);
  expect(body).toMatchObject({task_id:id,run_id:run,head_sha:c.head_sha,pr_number:c.pr_number,main_sha:f.snapshot.main});
  expect(body.candidate_sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(body).not.toHaveProperty('evidence');
  expect((await read(f.input.authority_id)).status).toBe(409);
  state.remote={...f.snapshot,head:'a'.repeat(40)};
  expect((await read(run)).status).toBe(409);
  state.remote=f.snapshot;state.running=false;
  expect((await read(run)).status).toBe(409);state.running=true;
 });
});
