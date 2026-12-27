#!/usr/bin/env node
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {after,before,test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import pg from 'pg';
import {launchFoundationSupervisor} from '../commander-workflow/foundation-worker.mjs';
import {appServerFixture} from '../commander-workflow/__tests__/app-server-fixture.mjs';
import {loadCommanderManifest} from '../commander-workflow/host.mjs';
import {stopOwnedHost} from '../commander-workflow/host-heartbeat.mjs';
import {actionIdentity,normalizeCommanderRun} from '../../src/orchestrator/commander-decision.js';
import {createCommanderActionStore} from '../../src/durable/commander-action-store.js';
import {validNativeWorkflowVerification} from '../../src/workflow-foundation/workflow-result.js';

const url=new URL(process.env.TEST_DB_URL);
assert.equal(url.protocol,'postgresql:');
assert.equal(url.hostname,'127.0.0.1');
assert.equal(url.pathname,'/cecelia_scratch');
assert.equal(url.search,'');
const schema='native_'+randomUUID().replaceAll('-','');
const dbos=schema+'_dbos';
const db=new pg.Client({connectionString:url.href});
let created=false;
before(async()=>{
  await db.connect();
  assert.equal((await db.query('SELECT current_database() AS name')).rows[0].name,'cecelia_scratch');
  await db.query('CREATE SCHEMA '+schema);
  created=true;
  await db.query('SET search_path TO '+schema);
  for(const migration of ['558_commander_activity_actions','559_commander_activity_attempts']){
    await db.query(fs.readFileSync(new URL('../../migrations/'+migration+'.sql',import.meta.url),'utf8'));
  }
});
after(async()=>{
  try {
    if(created)await db.query('DROP SCHEMA IF EXISTS '+schema+', '+dbos+' CASCADE');
  } finally {await db.end();}
});

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const read=file=>JSON.parse(fs.readFileSync(file));
const write=(file,value)=>fs.writeFileSync(file,JSON.stringify(value),{mode:0o600});
async function until(check){
  for(let i=0;i<500;i++){
    if(check())return;
    await delay(30);
  }
  throw Error('native_fixture_timeout');
}
function exited(pid){
  try{process.kill(pid,0);return false;}
  catch(error){if(error.code==='ESRCH')return true;throw error;}
}

const app='#!'+process.execPath+'\n'+appServerFixture(`
  const {task_id,run_id}=JSON.parse(fs.readFileSync('../frozen/workflow-run-input.json'));
  if(!fs.existsSync('effects')){
    const child='733bdd86-6c92-481b-a04d-ff1c84c80753';
    notify('turn/started',{turn:{id:turnId,startedAt:1760000000}});
    notify('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:18,outputTokens:7,cachedInputTokens:3}}});
    notify('item/completed',{item:{id:child,type:'subAgentActivity',kind:'started',
      agentThreadId:child,agentPath:'/root/part1',model:'fixture-child'}});
    notify('thread/tokenUsage/updated',{threadId:child,tokenUsage:{total:{inputTokens:8,outputTokens:4}}});
    notify('turn/completed',{threadId:child,turn:{id:turnId,status:'completed',startedAt:1760000001,completedAt:1760000005}});
    notify('thread/goal/updated',{goal});
    fs.writeFileSync('effects','12');
    fs.writeFileSync('paused.tmp',JSON.stringify({host:process.ppid,app:process.pid}));
    fs.renameSync('paused.tmp','paused');
    for(let i=0;i<1500&&!fs.existsSync('release');i++)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
    if(!fs.existsSync('release')||fs.readFileSync('release','utf8')!=='deliver')process.exit(0);
  }
  assert.equal(fs.readFileSync('effects','utf8'),'12');
  for(let step=3;step<=5;step++)fs.appendFileSync('effects',String(step));
  fs.writeFileSync('workflow-result.json',JSON.stringify({task_id,run_id,status:'completed',
    summary:'五步已交件',evidence:[{ref:'effects'}]}));
  if(fs.existsSync('release')&&fs.readFileSync('release','utf8')==='deliver')process.exit(0);
  finishTurn();
`);
const verifier=`
  import fs from 'node:fs';
  export function verifyWorkflowDelivery({runDir}){
    const actual=fs.readFileSync(runDir+'/workflow-agent/workspace/effects','utf8');
    fs.appendFileSync(runDir+'/readback',actual);
    return {verified:actual==='12345',evidence:[{ref:'readback'}]};
  }
`;

function prepare(root){
  const goal='按顺序执行五步，先核验已有证据，从首个缺失步骤继续。';
  const activities=[1,2,3,4,5].map(order=>({
    key:'part'+order,order,budget:{max_duration_s:2,heartbeat_s:1},
    failure:{empty_ok:[],retryable:[],fatal:['error'],needs_human:{cases:[]}},
    runtime:{phase:'source',protocol:'json-stdio-v1',entry:'work.mjs'},
  }));
  const home=path.join(root,'auth'),codexBin=path.join(root,'fixture.cjs');
  fs.mkdirSync(home,{mode:0o700});
  write(path.join(home,'auth.json'),{auth_mode:'apikey',OPENAI_API_KEY:'fixture-credential'});
  fs.writeFileSync(codexBin,app,{mode:0o700});
  fs.writeFileSync(path.join(root,'plan.txt'),goal);
  fs.writeFileSync(path.join(root,'verify.mjs'),verifier);
  const profile={cwd:root,commander:{provider:'codex',codexBin,codexBinSha256:hash(app)},
    codex_auth:{mode:'api-only',home},files:{'plan.txt':hash(goal),'verify.mjs':hash(verifier)},
    workflow_agent:{workflow_skill:'plan.txt',result_verifier:'verify.mjs'}};
  const manifest={profile,run:{schema_version:1,task_id:randomUUID(),run_id:randomUUID(),deadline_ms:Date.now()+60000,
    commander_timeout_ms:1000,input:{run_tag:'native-recovery'},contract:{workflow:'example',goal,activities}}};
  const manifestPath=path.join(root,'manifest.json');
  write(manifestPath,manifest);
  return {manifest,manifestPath,runDirectory:root,agentWorkflow:true,resultPath:path.join(root,'result.json')};
}

const refusals={
  tamper:'workflow_recovery_verification_failed',
  live:'workflow_recovery_executor_live',
  pending:'workflow_recovery_action_pending',
  drift:'workflow_parent_goal_mismatch',
  thread:'workflow_recovery_thread_drift',
  input:'workflow_recovery_input_drift',
  unverified:'workflow_recovery_verifier_required',
};
for(const mode of ['resume','deliver',...Object.keys(refusals)]){
  test('原生 Host 冷恢复 '+mode,async t=>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'native-recovery-')));
    const prepared=prepare(root);
    if(mode==='unverified'){
      delete prepared.manifest.profile.workflow_agent.result_verifier;
      write(prepared.manifestPath,prepared.manifest);
    }
    const run=normalizeCommanderRun(loadCommanderManifest(prepared.manifestPath).run);
    const workspace=path.join(root,'workflow-agent/workspace');
    const file=name=>path.join(workspace,name);
    const heartbeat=path.join(root,'heartbeat'),nonce=randomUUID();
    const env={PATH:process.env.PATH,HOME:root,TMPDIR:root,DBOS_DURABLE_ENABLED:'true',
      COMMANDER_DATABASE_URL:url.href,COMMANDER_DATABASE_SCHEMA:schema,COMMANDER_DBOS_SCHEMA:dbos,
      COMMANDER_HOST_HEARTBEAT:JSON.stringify({file:heartbeat,nonce})};
    const launch=()=>launchFoundationSupervisor(prepared,{env,onActivityProgress:()=>{}});
    const first=launch();
    let appPid;
    t.after(async()=>{
      if(fs.existsSync(workspace)&&!fs.existsSync(file('release')))fs.writeFileSync(file('release'),'exit');
      await first;
      if(appPid)await until(()=>exited(appPid));
      fs.rmSync(root,{recursive:true,force:true});
    });
    await until(()=>fs.existsSync(file('paused')));
    await until(()=>fs.readFileSync(file('../native.jsonl'),'utf8').includes('goal.updated'));
    const paused=read(file('paused')),owner=read(heartbeat);
    appPid=paused.app;
    assert.equal(owner.nonce,nonce);
    assert.equal(owner.identity.run_id,run.run_id);
    assert.equal(owner.pid,paused.host);
    assert.equal(fs.readFileSync(file('effects'),'utf8'),'12');
    await stopOwnedHost(owner);
    assert.equal((await first).signal,'SIGKILL');
    const delivered=['deliver','tamper','unverified'].includes(mode);
    if(mode!=='live'){
      fs.writeFileSync(file('release'),delivered?'deliver':'exit');
      await until(()=>exited(appPid));
    }else assert.equal(exited(appPid),false);
    if(mode==='thread')write(file('../thread.json'),{...read(file('../thread.json')),thread_id:randomUUID()});
    if(mode==='input'){
      const input=file('../frozen/workflow-run-input.json');
      fs.chmodSync(input,0o600);
      write(input,{...read(input),deadline_ms:run.deadline_ms+60000});
    }
    if(mode==='pending')await createCommanderActionStore(db).reserve(actionIdentity(run,'part3',{}),{deadline_ms:run.deadline_ms});
    if(mode==='drift')write(file('goal.json'),{...read(file('goal.json')),objective:'另一目标'});
    if(mode==='tamper')fs.appendFileSync(file('effects'),'!');
    const resumed=await launch();
    assert.equal(resumed.signal,null);
    const result=read(prepared.resultPath);
    const requests=fs.readFileSync(file('requests.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
    const calls=method=>requests.filter(request=>request.method===method);
    assert.equal(calls('thread/start').length,1);
    assert.equal(calls('thread/goal/set').length,1);
    assert.equal(calls('thread/resume').length,mode==='resume'?1:0,result.reason);
    const success=mode==='resume'||mode==='deliver';
    const expected=mode==='tamper'?'12345!':success||delivered?'12345':'12';
    assert.equal(fs.readFileSync(file('effects'),'utf8'),expected);
    const parent=await createCommanderActionStore(db).lookup(actionIdentity(run,'@native-parent',{runtime_revision:run.runtime_revision}));
    assert.equal(parent.deadline_ms,run.deadline_ms);
    assert.equal(result.run_id,run.run_id);
    assert.equal(result.task_id,run.task_id);
    if(!success){
      assert.equal(result.workflow_verification,undefined);
      assert.equal(result.status,'needs_review');
      assert.equal(result.reason,refusals[mode]);
      assert.notEqual(parent.result?.status,'agent_exited');
      if(mode==='live'){
        fs.writeFileSync(file('release'),'exit');
        await until(()=>exited(appPid));
        await launch();
        assert.equal(read(prepared.resultPath).status,'agent_exited');
        assert.equal(fs.readFileSync(file('effects'),'utf8'),'12345');
      }
      return;
    }
    assert.equal(result.status,'agent_exited',result.reason);
    assert.equal(parent.state,'settled');
    assert.deepEqual(parent.result.workflow_verification,result.workflow_verification);
    assert.equal(fs.readFileSync(path.join(root,'readback'),'utf8'),'12345');
    assert.ok(validNativeWorkflowVerification(result.workflow_verification,result.workflow_result,run,hash(verifier)));
    const sessions=result.agent_process.agent_sessions;
    assert.equal(sessions.length,2);
    const [main,child]=sessions;
    assert.equal(main.model,'fixture-parent');
    assert.equal(Date.parse(main.started_at),1760000000000);
    assert.deepEqual([main.tokens_in,main.tokens_out,main.cached_tokens],[18,7,3]);
    assert.deepEqual([child.activity_id,child.model,child.status,child.tokens_in,child.tokens_out],
      ['part1','fixture-child','completed',8,4]);
    assert.equal(Date.parse(child.ended_at),1760000005000);
    const get=calls('thread/goal/get')[0];
    assert.equal(get.params.threadId,calls('thread/goal/set')[0].params.threadId);
    if(mode==='resume'){
      const resume=calls('thread/resume')[0];
      assert.equal(resume.params.threadId,get.params.threadId);
      assert.ok(requests.indexOf(get)<requests.indexOf(resume));
    }
  });
}
