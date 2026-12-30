import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';
import request from 'supertest';
import { expect } from 'vitest';

const root=fileURLToPath(new URL('../../../../../',import.meta.url));
const digestRow=(pool,table,row)=>pool.query(`INSERT INTO ${table} SELECT * FROM jsonb_populate_record(NULL::${table},$1::jsonb)`,[row]);

// The sandbox accepts only an explicitly local scratch URL; all other database
// configuration is omitted so it starts its own isolated PostgreSQL instance.
function sandboxEnvironment(source=process.env) {
 const env={};
 for(const key of ['PATH','HOME','USER','LOGNAME','TMPDIR','LANG','LC_ALL','CI','GITHUB_ACTIONS'])
  if(source[key]!==undefined)env[key]=source[key];
 Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0'});
 for(const candidate of [source.F1_QA_DATABASE_URL,source.DATABASE_URL]) {
  try {
   const url=new URL(candidate);
   if(['postgres:','postgresql:'].includes(url.protocol)&&['127.0.0.1','localhost'].includes(url.hostname)
     &&url.pathname==='/cecelia_scratch'&&url.port!=='15432'&&!url.search&&!url.hash) {
    env.F1_QA_DATABASE_URL=url.href;break;
   }
  } catch { /* No usable local scratch connection. */ }
 }
 return env;
}

// Build versions through the protected sandbox's real registry and source admission.
export async function prepareRealIndependentFixture({pool,taskId,actor}) {
 const script=`import {createF1Sandbox} from './packages/brain/scripts/f1-authority/sandbox.mjs';
 const s=await createF1Sandbox();try {
 const r=await s.register();if(r.status!==200)throw Error(JSON.stringify(r));
 const authority=await s.authority(),proof=await s.proof(authority),tables={};
 for(const table of ['workflows','activities','workflow_activity_refs','activity_cells','activity_definition_versions','workflow_definition_versions'])
  tables[table]=(await s.pool.query('SELECT * FROM '+table)).rows;
 process.stdout.write(JSON.stringify({authority,proof,selection:s.result.coding_pathway_selection,verification:s.result.coding_pathway_verification,tables}));
 } finally {await s.close();}`;
 const data=JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',script],{cwd:root,env:sandboxEnvironment(),encoding:'utf8',timeout:120000,maxBuffer:8*1024*1024}));
 await pool.query(`CREATE TABLE activities(id uuid PRIMARY KEY,promise text);
 CREATE TABLE workflows(id uuid PRIMARY KEY,key text,capability_id uuid,status text);
 CREATE TABLE workflow_activity_refs(id uuid PRIMARY KEY,workflow_id uuid,activity_id uuid,slot_key text,sequence_no integer,active boolean);
 CREATE TABLE activity_cells(id uuid PRIMARY KEY,step_id uuid,journey_id uuid,assertion_ref text,assertion_revision integer);
 CREATE TABLE schema_version(version text PRIMARY KEY,description text);
 CREATE TABLE harness_impact_contracts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),task_id uuid,status text,contract_body jsonb);
 ALTER TABLE activities RENAME TO journey_steps;`);
 await pool.query((await readFile(new URL('../../../migrations/513_definition_versions.sql',import.meta.url),'utf8')));
 await pool.query('ALTER TABLE journey_steps RENAME TO activities');
 for(const table of ['workflows','activities','workflow_activity_refs','activity_cells','activity_definition_versions','workflow_definition_versions'])
  for(const row of data.tables[table])await digestRow(pool,table,row);
 const selection={...data.selection,actor};
 await pool.query("UPDATE tasks SET result=jsonb_set(result,'{coding_pathway_selection}',$2::jsonb) WHERE id=$1",[taskId,selection]);
 return data;
}

export function githubFixture(remote) {
 let state={main:remote.main,head:remote.head,base:remote.main,ci:'success',merged:false,puts:0,putMode:'success'};
 const repo=remote.repo,filename='scripts/ci/run-basic-check.mjs',path='/repos/'+repo;
 const api=async(input,init={})=>{
  const u=new URL(typeof input==='string'?input:input.href);if(u.hostname!=='api.github.com'||!u.pathname.startsWith(path+'/'))throw Error('外部网络被禁止');
  const suffix=u.pathname.slice(path.length+1),main=state.main,head=state.head;
  const pull={number:remote.number,html_url:remote.url,state:state.merged?'closed':'open',draft:false,merged:state.merged,changed_files:1,
   head:{sha:head,ref:remote.branch,repo:{full_name:repo}},base:{sha:state.base,ref:'main',repo:{full_name:repo,default_branch:'main'}}};
  let body;
  if(suffix===`pulls/${remote.number}/merge`&&init.method==='PUT'){
   state.puts++;state.putEntered?.();expect(JSON.parse(init.body)).toEqual({sha:head,merge_method:'squash'});
   if(state.putMode==='timeout'){state.merged=true;return await new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(Error('fixture timeout')),{once:true}));}
   state.merged=true;body={merged:true,sha:'f'.repeat(40)};
  }
  else if(suffix===`git/commits/${'f'.repeat(40)}`)body={sha:'f'.repeat(40),parents:[{sha:main}],tree:{sha:'e'.repeat(40)}};
  else if(suffix===`git/commits/${head}`)body={sha:head,tree:{sha:'e'.repeat(40)}};
  else if(suffix===`git/ref/heads/${remote.branch}`)body={ref:`refs/heads/${remote.branch}`,object:{type:'commit',sha:head}};
  else if(suffix==='git/ref/heads/main')body={ref:'refs/heads/main',object:{type:'commit',sha:main}};
  else if(suffix==='branches/main')body={commit:{sha:main}};
  else if(suffix==='pulls')body=[pull];
  else if(suffix===`pulls/${remote.number}`)body=state.merged?{...pull,merge_commit_sha:'f'.repeat(40)}:pull;
  else if(suffix===`pulls/${remote.number}/files`)body=[{filename,status:'modified'}];
  else if(suffix.startsWith('compare/')) {const [base,target]=suffix.slice(8).split('...');body={base_commit:{sha:base},merge_base_commit:{sha:base},status:base===target?'identical':'ahead'};}
  else if(suffix.startsWith('git/trees/')) {
   const id=suffix.slice(10);const map={[head]:['scripts','1'.repeat(40),'tree','040000'],['1'.repeat(40)]:['ci','2'.repeat(40),'tree','040000'],['2'.repeat(40)]:['run-basic-check.mjs','3'.repeat(40),'blob','100644']};
   const entry=map[id];if(!entry)throw Error('意外 tree');body={truncated:false,tree:[{path:entry[0],sha:entry[1],type:entry[2],mode:entry[3]}]};
  } else if(suffix==='branches/main/protection/required_status_checks')body={strict:true,contexts:['test'],checks:[]};
  else if(suffix===`commits/${head}/check-runs`)body={total_count:1,check_runs:[{name:'test',head_sha:head,status:'completed',conclusion:state.ci}]};
  else if(suffix===`commits/${head}/status`)body={sha:head,total_count:0,statuses:[]};
  else throw Error('意外 GitHub 请求 '+suffix);
  return Response.json(body);
 };
 return {state,fetchFn:api,tokenFn:async()=> 'isolated-fixture-token'};
}


async function prepareImpactFacts(pool,main) {
 await pool.query(`ALTER TABLE map_projection_runs ADD COLUMN created_at timestamptz DEFAULT now(),ADD COLUMN activated_at timestamptz DEFAULT now();
 ALTER TABLE map_manifest_versions ADD COLUMN version integer DEFAULT 1,ADD COLUMN source_decision_id uuid,ADD COLUMN activated_at timestamptz DEFAULT now(),ADD COLUMN created_at timestamptz DEFAULT now();
 ALTER TABLE activity_cells ADD COLUMN assertion_source_repo text,ADD COLUMN cell_key text;
 CREATE TABLE graph_edges(repo text,scanned_at timestamptz); CREATE TABLE test_registry(repo text,scanned_at timestamptz);
 CREATE TABLE api_registry(repo text,scanned_at timestamptz); CREATE TABLE db_schema_registry(repo text,scanned_at timestamptz);
 CREATE TABLE graph_snapshot_versions(repo text,source_revision text); CREATE TABLE graph_edge_snapshots(repo text,source_revision text,src_path text,dst_path text,edge_type text);
 CREATE TABLE value_streams(id uuid,capability_code text,name text,parent_journey_id uuid);
 CREATE TABLE capabilities(id uuid,capability_code text,name text,parent_journey_id uuid);
 CREATE TABLE journey_features(id uuid,name text,unit_test_path text,workflow_ref text,guard_ref text,journey_id uuid,status text);
 INSERT INTO graph_edges VALUES('cecelia',now());INSERT INTO test_registry VALUES('cecelia',now());
 INSERT INTO api_registry VALUES('cecelia',now());INSERT INTO db_schema_registry VALUES('cecelia',now());
 INSERT INTO capabilities VALUES('e6f803f2-8c48-4cce-a7a1-5b1bda5e9c29','F1','F1',gen_random_uuid());`);
 await pool.query("INSERT INTO graph_snapshot_versions VALUES('cecelia',$1)",[main]);
 const id=(await pool.query("INSERT INTO map_projection_runs(id,scope_key,status,projection_digest,manifest_version_id,manifest_digest,projector_version,fact_revisions) SELECT gen_random_uuid(),scope_key,'superseded',projection_digest,manifest_version_id,manifest_digest,projector_version,jsonb_build_object('cecelia',$1::text) FROM map_projection_runs WHERE status='active' RETURNING id",[main])).rows[0].id;
 await pool.query("INSERT INTO map_projection_nodes SELECT $1,node_id,node_type,node_key,name,source_refs,attributes FROM map_projection_nodes WHERE run_id<>$1",[id]);
}

export async function checkRealIndependentReadiness({pool,f,run,remote,prepared,setReal,checkDelivery}) {
 const {registerTaskStatusRoutes}=await import('../../routes/tasks-status.js');
 const originalResult=(await pool.query('SELECT result FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].result;
 const app=express();app.use(express.json());registerTaskStatusRoutes(app);
 const candidate={schema_version:1,stage:'candidate',task_id:f.input.task_id,actor:f.input.claimer,current_run_id:run,
  repo:remote.repo,branch:remote.branch,pr_number:remote.number,pr_url:remote.url,head_sha:remote.head,pr_state:'OPEN',merged:false,
  recorded_at:new Date().toISOString(),facts:['initial'],dod_evidence:{},
  evidence:prepared.verification.evidence.map(item=>({path:item.ref,sha256:item.sha256,command:'fixture',result:'PASS'}))};
 const net=githubFixture(remote),options={tokenFn:net.tokenFn,fetchFn:net.fetchFn};setReal(true,options);
 const {attachReviewedCandidate}=await import('./managed-pr-review-real-cases.js');
 const priorFetch=globalThis.fetch;let review;
 try {globalThis.fetch=async(input,init)=>{const url=new URL(typeof input==='string'?input:input.href??input.url);return url.hostname==='api.github.com'?net.fetchFn(input,init):priorFetch(input,init);};
  ({review}=await attachReviewedCandidate({pool,f,run,remote,candidate,criteria:prepared.selection.acceptance,githubOptions:options,networkState:net.state}));
 } finally {globalThis.fetch=priorFetch;}
 const proof=structuredClone(prepared.proof),verification={...prepared.verification,task_id:f.input.task_id,actor:f.input.claimer,pr_url:remote.url,head_sha:remote.head};
 Object.assign(proof,{task_id:f.input.task_id,repo:remote.repo,pr:remote.number,base:remote.main,head:remote.head,development_run_id:run,development_actor:f.input.claimer});
 proof.f1_authority.head=remote.head;for(const layer of proof.f1_authority.layers)layer.revision=remote.head;
 await pool.query("UPDATE tasks SET result=result||$2::jsonb WHERE id=$1",[f.input.task_id,{coding_pathway_verification:verification,independent_e2e:proof}]);
 await prepareImpactFacts(pool,remote.main);
 const priorScope=process.env.CECELIA_MAP_REPO_SCOPES;process.env.CECELIA_MAP_REPO_SCOPES='cecelia=cecelia';
 const {readCandidateF1Impact}=await import('../../f1-authority-source/candidate-impact.js');
 const {registerTaskReadRoutes}=await import('../../routes/task-read-routes.js');
 const shippingOptions={ciOptions:options,reservationOptions:{githubOptions:options},
  gateOptions:{readCandidateImpact:(db,id)=>readCandidateF1Impact(db,id,{resolveToken:net.tokenFn,fetchFn:net.fetchFn})}};
 const router=express.Router();registerTaskReadRoutes(router,pool,{managedPrShippingOptions:shippingOptions});app.use('/real',router);
 setReal(true,options);
 const originalFetch=globalThis.fetch;globalThis.fetch=async(input,init)=>{const url=new URL(typeof input==='string'?input:input.href??input.url);return url.hostname==='api.github.com'?net.fetchFn(input,init):originalFetch(input,init);};
 try {
  const read=()=>request(app).get(`/real/${f.input.task_id}/managed-pr-shipping-readiness`).query({run_id:run});
  const row=(await pool.query('SELECT payload FROM tasks WHERE id=$1',[f.input.task_id])).rows[0];
  const {f1WriteSetContains}=await import('../../workflow-foundation/director-f1-domains.js');
  expect(f1WriteSetContains(row.payload.director_coding_scope,['scripts/ci/run-basic-check.mjs']),JSON.stringify(row.payload.director_coding_scope)).toBe(true);
  const ready=await read();expect(ready.status,JSON.stringify(ready.body)).toBe(200);
  expect(ready.body).toMatchObject({task_id:f.input.task_id,run_id:run,head_sha:remote.head,main_sha:remote.main,required_checks:['test']});
  const {checkRealMergeAction}=await import('./managed-pr-merge-real-cases.js');
  const merge=await checkRealMergeAction({pool,f,run,remote,net,ready:ready.body,shippingOptions,review});
  await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,evidence,0,sha256}',to_jsonb(repeat('0',64))) WHERE id=$1",[f.input.task_id]);expect((await read()).status).toBe(409);
  await pool.query("UPDATE tasks SET result=jsonb_set(result,'{ship_candidate,evidence,0,sha256}',to_jsonb($2::text)) WHERE id=$1",[f.input.task_id,candidate.evidence[0].sha256]);
  net.state.ci='failure';expect((await read()).status).toBe(409);net.state.ci='success';
  net.state.main='9'.repeat(40);expect((await read()).status).toBe(409);
  net.state.main=remote.main;
  if(checkDelivery)await checkDelivery(merge);
 } finally {globalThis.fetch=originalFetch;setReal(false);if(priorScope===undefined)delete process.env.CECELIA_MAP_REPO_SCOPES;else process.env.CECELIA_MAP_REPO_SCOPES=priorScope;await pool.query('UPDATE tasks SET result=$2 WHERE id=$1',[f.input.task_id,originalResult]);}
}
