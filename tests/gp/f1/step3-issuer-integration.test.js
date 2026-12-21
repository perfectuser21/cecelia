import { it, expect, vi, afterEach } from 'vitest';
import express from 'express';
import { once } from 'node:events';
import { createCodingMergeGateRouter } from '../../../packages/brain/src/routes/coding-merge-gate.js';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { issuePotetoQa, potetoQaObservationDigest } from '../../../packages/brain/scripts/fleet-worker/poteto-qa-issuer.mjs';
import { readIndependentE2E } from '../../../packages/brain/src/lib/poteto-independent-e2e.js';

// 两个版本均从已有签发入口进入。仅模型事件和账本在内存模拟，命令用独立 Node 进程执行。
afterEach(()=>{ vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const hash = x => createHash('sha256').update(x).digest('hex');
const criterion = '去重后保留两项';
const stdin = 'x x y';
const programs = {
  ['a'.repeat(40)]: 's => s.split(" ").length',
  ['b'.repeat(40)]: 's => new Set(s.split(" ")).size',
};

async function exercise(mode) {
  const id = randomUUID(), actor = 'dev', qaActor = 'reviewer', branch = 'cp-integration';
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const [base, head] = Object.keys(programs);
  const repo = 'perfectuser21/cecelia', pr = 42, pr_url = 'https://github.com/'+repo+'/pull/'+pr;
  const acceptance = [criterion], playbook = 'bug-fix', source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
  const pin = { task_id:id, repo, pr, base, head, run_id:randomUUID(), development_run_id:null,
    criteria_sha256:hash(JSON.stringify(acceptance)) };
  const evidence = {criterion,ref:'/test/result',sha256:hash('sample')};
  const result = {
    coding_pathway_selection:{ actor, playbook, source_revision, intent:'验证去重', acceptance },
    ship_candidate:{schema_version:1,task_id:id,repo,pr_number:pr,pr_url,head_sha:head,actor,stage:'candidate',
      pr_state:'OPEN',merged:false,evidence:[{path:evidence.ref,sha256:evidence.sha256}]},
    coding_pathway_stage_verification:{schema_version:1,task_id:id,actor,playbook,source_revision,head_sha:head,
      pr_url,stage:'candidate',verdict:'recorded',pending_criteria:[],evidence:[evidence]},
  };
  const task = {id,claimed_by:actor,status:'in_progress',task_type:'dev',executor_kind:'headed-session',result,
    payload:{branch,repo:'cecelia',base_sha:base,routing_receipt_id:randomUUID(),work_kind:'coding_mutation',headed_manual:'true'}};
  const calls = [], threads = [], writes = [];
  function execute(revision,input) {
    const code = 'console.log(('+programs[revision]+')(require("fs").readFileSync(0,"utf8")))';
    const run = spawnSync(process.execPath,['-e',code],{input,encoding:'utf8',env:{},timeout:5000});
    if (run.error || run.status !== 0) throw run.error ?? Error(run.stderr);
    calls.push([revision,input,run.stdout.trim()]);
    return {revision,code:run.status,stdout:run.stdout,stderr:run.stderr};
  }
  function events(answer,items=[]) {
    const thread_id=randomUUID();
    threads.push(thread_id);
    return [{type:'thread.started',thread_id},{type:'turn.started'},...items,
      {type:'item.completed',item:{type:'agent_message',text:JSON.stringify(answer)}},
      {type:'turn.completed'}].map(row=>JSON.stringify(row)).join('\n');
  }
  async function runRevision(request) {
    const run=execute(request.revision,request.stdin);
    const passed=run.stdout.trim()==='2';
    const record={provider:'codex',code:0,repo,revision:run.revision,actor:request.qa_actor,
      qa_run_id:request.qa_run_id,stdin_sha256:hash(request.stdin),observations:[{criterion,passed,
        observation:run.stdout,bytes:Buffer.from(run.stdout),case_id:null,case_pin:{kind:'sha256',value:hash(stdin)}}]};
    return {...record,stdout:events({verdict:passed?'PASS':'FAIL',evidence_sha256:potetoQaObservationDigest(record)})};
  }
  async function runSession(request) {
    const args={args:[],stdin};
    const pair={runId:request.runId,pin:request.pin,image:request.image,operation:{entry:request.entry,...args},
      base:execute(request.pin.base,args.stdin),head:execute(request.pin.head,args.stdin)};
    const digest=hash(JSON.stringify(pair)), receipt=JSON.stringify({digest,evidence:pair});
    const call={type:'mcp_tool_call',id:'compare',server:'direct',tool:'compare_cli',arguments:args};
    const passed=pair.head.stdout.trim()==='2' && pair.base.stdout.trim()==='3';
    const answer={digest,verdict:passed?'PASS+NOTES':'FAIL',notes:'已对照两版',
      checks:[{criterion,passed,reason:pair.base.stdout+' -> '+pair.head.stdout}]};
    if(mode==='漂移')task.claimed_by='other';
    if(mode==='失败')answer.verdict='FAIL';
    return {receipt,stdout:events(answer,mode==='缺证'?[]:[{type:'item.started',item:call},
      {type:'item.completed',item:{...call,status:'completed',result:{content:[{type:'text',text:receipt}]}}}])};
  }
  // PR 数据保持不变，单独改变 GitHub 的实时主线。仅替换外部存储和远程读取。
  let live=base;
  const token=randomUUID();
  vi.stubEnv('CECELIA_INTERNAL_TOKEN',token);
  vi.stubEnv('GITHUB_TOKEN',randomUUID());
  const localFetch=globalThis.fetch;
  vi.stubGlobal('fetch',async url=>Response.json(String(url).endsWith('/git/ref/heads/main')
    ? {ref:'refs/heads/main',object:{type:'commit',sha:live}}
    : {number:pr,html_url:pr_url,state:'open',draft:false,merged:false,
      head:{sha:head,ref:branch,repo:{full_name:repo}},base:{ref:'main',sha:base,repo:{full_name:repo,default_branch:'main'}}}));
  const pool={query:async (sql,values)=>{
    if (sql.includes('UPDATE tasks')) {
      result.independent_e2e=values[3];
      writes.push(readIndependentE2E(task,pin,publicKey));
      return {rows:[{independent_e2e:result.independent_e2e}]};
    }
    return {rows:[{...task,canonical_f1_required:false,canonical_f1_route_valid:true}]};
  }};
  const app=express();
  app.use(express.json(),createCodingMergeGateRouter({pool,independentPublicKey:publicKey,
    transaction:(db,_id,fn)=>fn(db),readCandidateImpact:async()=>({required:false})}));
  // 在断网验收镜像中直接使用 Node 的回环 HTTP，不依赖开发机的测试客户端。
  async function api(method,body) {
    const server=app.listen(0,'127.0.0.1');
    try {
      await once(server,'listening');
      const url='http://127.0.0.1:'+server.address().port+'/candidate/independent?'+new URLSearchParams({repo,pr,base,head});
      const r=await localFetch(url,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
        body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
      return {status:r.status,body:await r.json()};
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }
  const deps={signingKey:privateKey,runRevision,readTask:async()=>task,readAuthority:async()=>null,
    readPullRequest:async()=>({repo,pr,base,head,state:'OPEN',merged:false,head_ref:branch,base_ref:'refs/heads/main'}),
    writeProof:async({independent_e2e})=>{
      const saved=await api('POST',{independent_e2e});
      return saved.status===200 && saved.body.independent?.qa_run_id===pin.run_id;
    }};
  if(mode!=='旧版')deps.directCli={entry:'count.cjs',image:'sha256:'+hash('node'),runSession};
  if(mode==='旧拒绝')result.coding_pathway_qa_failure={exit_code:88};
  const job={pin,stdin,qaActor:mode==='自验'?actor:qaActor,afterMerge:mode==='未决'?[criterion]:[]};
  const alternatives=[];
  if(mode==='单会话'){
    for(const directCli of [deps.directCli,undefined]){
      const other=await issuePotetoQa({...job,pin:{...pin,run_id:randomUUID()}},{...deps,directCli,writeProof:async()=>true});
      expect(readIndependentE2E({...task,result:{...result,independent_e2e:other}},pin,publicKey)).toBeTruthy();
      alternatives.push(other);
    }
    calls.length=threads.length=0;
  }
  const issued=issuePotetoQa(job,deps);
  if(!['旧版','单会话'].includes(mode)) {
    await expect(issued).rejects.toThrow();
    expect(writes).toEqual([]);
    return;
  }
  const envelope=await issued;
  expect(calls).toEqual([[base,stdin,'3'],[head,stdin,'2']]);
  expect(writes).toEqual([expect.objectContaining({qa_run_id:pin.run_id,qa_actor:qaActor,base,head,
    verdict:mode==='旧版'?'PASS':'PASS+NOTES',pending_criteria:[]})]);
  expect(new Set(threads).size).toBe(mode==='旧版'?2:1);
  expect((await api('GET')).body.independent).toEqual(writes[0]);
  if(mode==='单会话'){
    for(const other of alternatives){
      const retry=await api('POST',{independent_e2e:other});
      expect(retry.status,JSON.parse(Buffer.from(other.body,'base64url')).schema_version).toBe(409);
      expect(writes).toHaveLength(1);
      expect(result.independent_e2e).toEqual(envelope);
    }
    live='d'.repeat(40);
    for (const response of [await api('POST',{independent_e2e:envelope}),await api('GET')]) {
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('CODING_MERGE_GITHUB_MISMATCH');
    }
    expect(writes).toHaveLength(1);
    expect(result.independent_e2e).toEqual(envelope);
    live=base;
    expect((await api('GET')).body.independent).toEqual(writes[0]);
  }
  result.independent_e2e={...envelope,body:Buffer.from('{}').toString('base64url')};
  expect(readIndependentE2E(task,pin,publicKey)).toBeNull();
}
it.each(['旧版','单会话','自验','漂移','失败','缺证','未决','旧拒绝'])('统一签发及读回 %s',exercise);
