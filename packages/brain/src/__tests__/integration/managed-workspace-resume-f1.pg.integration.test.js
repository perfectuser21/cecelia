import { randomUUID } from 'node:crypto';
import { beforeAll,afterAll,it,expect,vi } from 'vitest';
import { activateManagedWorkspaceResume } from '../../lib/managed-workspace-resume.js';
import { createResumePgFixture } from './managed-workspace-resume-fixture.js';
const state=vi.hoisted(()=>({pool:null,remote:null,delay:0,useReal:false,githubOptions:null,compareFixture:false}));
vi.mock('../../db.js',()=>({default:{query:(...x)=>state.pool.query(...x),connect:(...x)=>state.pool.connect(...x)}}));
vi.mock('../../github-credentials.js',()=>({resolveGitHubToken:async()=> 'isolated-fixture-token'}));
vi.mock('../../lib/managed-pr-update-github.js',async original=>{const real=await original();return {...real,isManagedPrUpdateAncestor:async(...args)=>state.compareFixture?true:real.isManagedPrUpdateAncestor(...args)};});
vi.mock('../../lib/managed-pr-resume-github.js',async original=>{const real=await original();return {...real,readManagedPrResumeGithub:async(input,options)=>{if(state.useReal)return real.readManagedPrResumeGithub(input,{...state.githubOptions,...options});const ms=state.delay;state.delay=0;if(ms)await new Promise(resolve=>setTimeout(resolve,ms));return {...structuredClone(state.remote),...(options?.includePrBase?{pr_base_sha:state.remote.pr_base_sha??state.remote.main}:{})};}};});
const ctx=createResumePgFixture({prefix:'workspace_f1_',allowLoopback:true});let pool;beforeAll(async()=>{await ctx.setup();pool=state.pool=ctx.getPool();});afterAll(()=>ctx.teardown());
const {fixture}=ctx;

it('真实 F1 权威与真实项目闸在预留事务中通过，权威撤销则回滚',async()=>{
 const {resolveF1Scope}=await import('../../workflow-foundation/director-f1.js');
 const {f1ScopedBranch}=await import('../../workflow-foundation/director-f1-domains.js');
 const {digest}=await import('../../orchestrator/commander-decision.js');
 const {digestMapManifest}=await import('../../lib/map-manifest-schema.js');
 const {digestMapProjection,MAP_PROJECTOR_VERSION}=await import('../../lib/map-projector.js');
 const f=await fixture(),area='bdf1f5c1-77bd-4c4c-9f6e-e7c1fc46f358',project='b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1';
 await pool.query(`ALTER TABLE tasks ADD COLUMN prd_content text;
  ALTER TABLE initiative_runs ADD COLUMN orchestrator_version text;
  ALTER TABLE work_routing_receipts ADD COLUMN router_version text,ADD COLUMN pipeline text,ADD COLUMN change_kind text,
   ADD COLUMN impact_contract_required boolean,ADD COLUMN map_scope jsonb,ADD COLUMN anchor_generation int DEFAULT 0,
   ADD COLUMN created_at timestamptz DEFAULT now(),ADD COLUMN map_scope_validation_version text;
  CREATE TABLE execution_nodes(canonical_id text,machine_registry_id uuid,current_version_id uuid);
  CREATE TABLE execution_node_versions(id uuid,machine_registry_id uuid,state text,endpoints jsonb,platform text DEFAULT 'darwin');
  CREATE TABLE execution_grants(id uuid,node_version_id uuid,state text,surface text,provider text,account_id text,profile_id text,repo_scope text[],expires_at timestamptz,evidence_task_id uuid);
  CREATE TABLE system_registry(id uuid,name text,metadata jsonb,status text,type text DEFAULT 'machine');
  CREATE TABLE map_scope_repositories(scope_key text,repo text,adapter_key text,adapter_config jsonb);
  CREATE TABLE map_manifest_versions(id uuid,scope_key text,status text,manifest jsonb,digest text);
  CREATE TABLE map_projection_runs(id uuid,scope_key text,status text,projection_digest text,manifest_version_id uuid,manifest_digest text,projector_version text,fact_revisions jsonb);
  CREATE TABLE map_projection_nodes(run_id uuid,node_id text,node_type text,node_key text,name text,source_refs jsonb,attributes jsonb);
  CREATE TABLE map_projection_edges(run_id uuid,edge_id text,edge_type text,edge_key text,from_node_id text,to_node_id text,source_refs jsonb,attributes jsonb);
  CREATE TABLE projects(id uuid,area_id uuid,status text);CREATE TABLE areas(id uuid,archived boolean);
  `);
 const machine=randomUUID(),version=randomUUID(),manifest=randomUUID(),projection=randomUUID();
 const capability={key:'F1',exact_paths:['scripts/ci/run-basic-check.mjs'],path_prefixes:['scripts/ci/']};
 await pool.query("INSERT INTO system_registry(id,name,metadata,status) VALUES($1,'worker','{}','active')",[machine]);
 await pool.query("INSERT INTO execution_node_versions(id,machine_registry_id,state,endpoints) VALUES($1,$2,'active',$3)",[version,machine,{worker:'http://127.0.0.1:15231'}]);
 await pool.query("INSERT INTO execution_nodes VALUES('us-mac-m4',$1,$2)",[machine,version]);
 await pool.query("INSERT INTO execution_grants VALUES(gen_random_uuid(),$1,'active','harness','codex','team6','managed-coding',ARRAY['perfectuser21/cecelia'],NULL,NULL)",[version]);
 await pool.query("INSERT INTO map_scope_repositories VALUES('cecelia','cecelia','legacy-ledger-v1',$1)",[{aliases:['perfectuser21/cecelia']}]);
 const manifestBody={capabilities:[capability]},manifestDigest=digestMapManifest(manifestBody);
 const node={node_id:'a'.repeat(64),node_type:'capability',node_key:'F1',name:'F1',source_refs:[],attributes:{exact_paths:capability.exact_paths,path_prefixes:capability.path_prefixes}};
 const projectionDigest=digestMapProjection({scope_key:'cecelia',manifest_digest:manifestDigest,fact_revisions:{},projector_version:MAP_PROJECTOR_VERSION,nodes:[node],edges:[]});
 await pool.query("INSERT INTO map_manifest_versions VALUES($1,'cecelia','active',$2,$3)",[manifest,manifestBody,manifestDigest]);
 await pool.query("INSERT INTO map_projection_runs VALUES($1,'cecelia','active',$2,$3,$4,$5,'{}')",[projection,projectionDigest,manifest,manifestDigest,MAP_PROJECTOR_VERSION]);
 await pool.query("INSERT INTO map_projection_nodes VALUES($1,$2,'capability','F1','F1','[]',$3)",[projection,node.node_id,node.attributes]);
 await pool.query("INSERT INTO areas VALUES($1,false)",[area]);await pool.query("INSERT INTO projects VALUES($1,$2,'active')",[project,area]);
 const oldRoutes=process.env.DIRECTOR_PROJECT_ROUTES,oldWrite=process.env.DIRECTOR_INTAKE_WRITE,oldCandidateToken=process.env.KERNEL_FLEET_BRIDGE_TOKEN;
 let candidateServer;let candidateLive=true;const exitedRuns=new Set();const inspectControl={delay:0,count:0,onInspect:null};
 const grant={area_id:area,project_id:project,expires_at:'2099-01-01T00:00:00Z',workflows:[],coding:{map_node:'F1'}};
 process.env.DIRECTOR_PROJECT_ROUTES=JSON.stringify([grant]);process.env.DIRECTOR_INTAKE_WRITE='1';
 try {
  const prior=(await pool.query('SELECT payload FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].payload;
  const request={kind:'coding',area_id:area,project_id:project,request_id:prior.director_request_id,title:'修复 CI 脚本',goal:'修复 CI 脚本问题',depends_on:[]};
  const scope=await resolveF1Scope(pool,request,grant);expect(scope).toBeTruthy();
  const branch=f1ScopedBranch(request,scope),p={...prior,base_ref:'refs/heads/main',map_scope:['F1'],change_kind:'code',branch,director_coding_scope:scope,director_request_hash:digest(request)};
  const e={branch,base_sha:p.base_sha,base_repo:p.base_repo,base_ref:p.base_ref,director_coding_scope:scope,
   director_machine:{request_hash:p.director_request_hash,task_id:f.input.task_id,request_id:p.director_request_id,area_id:area,project_id:project}};
  await pool.query(`UPDATE tasks SET area_id=$2,project_id=$3,title=$4,description=$5,payload=$6 WHERE id=$1`,[f.input.task_id,area,project,request.title,request.goal,p]);
  await pool.query(`UPDATE work_routing_receipts SET source_id=$2,evidence=$3,router_version='work-router-v1',pipeline='agent_development',
   change_kind='code',impact_contract_required=false,map_scope='["F1"]',map_scope_validation_version='active-business-node-v1' WHERE task_id=$1`,
  [f.input.task_id,`director:${area}:${project}:${p.director_request_id}`,e]);
  await pool.query(`UPDATE task_runs SET context=jsonb_set(context,'{coding_launch,branch}',to_jsonb($2::text)),
   result=jsonb_set(result,'{managed_coding_exit,branch}',to_jsonb($2::text)) WHERE task_id=$1`,[f.input.task_id,branch]);
  await pool.query(`UPDATE task_events SET payload=jsonb_set(payload,'{branch}',to_jsonb($2::text)) WHERE task_id=$1 AND event_type='managed_coding_exit_reconciled'`,[f.input.task_id,branch]);
  const report=JSON.parse(f.input.report);Object.assign(report,{branch,scope,files:[{path:'scripts/ci/run-basic-check.mjs',sha256:'b'.repeat(64),mode:'100644'}]});f.input.report=JSON.stringify(report);
  f.identity.branch=branch;delete f.options.checkAuthority;delete f.options.projectGate;delete f.options.reserveSeat;
  const {hasBlockedWorkspaceF1Authority}=await import('../../lib/managed-project-dispatch.js');
  const blockedAuthority=async()=>{const {rows:[task]}=await pool.query('SELECT * FROM tasks WHERE id=$1',[f.input.task_id]);return hasBlockedWorkspaceF1Authority(pool,task,{runId:f.input.run_id,claimer:f.input.claimer,claimEpoch:f.input.claim_epoch});};
  expect(await blockedAuthority()).toBe(true);
  await pool.query("UPDATE tasks SET blocked_reason='other' WHERE id=$1",[f.input.task_id]);
  expect(await blockedAuthority()).toBe(false);
  await pool.query("UPDATE tasks SET blocked_reason='managed_coding_worker_exited',status='queued' WHERE id=$1",[f.input.task_id]);
  expect(await blockedAuthority()).toBe(false);
  await pool.query("UPDATE tasks SET status='blocked' WHERE id=$1",[f.input.task_id]);
  await pool.query("UPDATE execution_grants SET state='revoked' WHERE node_version_id=$1",[version]);
  expect(await blockedAuthority()).toBe(false);
  await pool.query("UPDATE execution_grants SET state='active' WHERE node_version_id=$1",[version]);
  await pool.query("INSERT INTO work_routing_receipts(id,task_id,supersedes_receipt_id) SELECT gen_random_uuid(),task_id,id FROM work_routing_receipts WHERE task_id=$1",[f.input.task_id]);
  expect(await blockedAuthority()).toBe(false);
  await pool.query('DELETE FROM work_routing_receipts WHERE task_id=$1 AND supersedes_receipt_id IS NOT NULL',[f.input.task_id]);
  const {canDispatchBlockedWorkspaceF1}=await import('../../lib/managed-project-dispatch.js');
  const blockedProject=async()=>{const {rows:[task]}=await pool.query('SELECT * FROM tasks WHERE id=$1',[f.input.task_id]);return canDispatchBlockedWorkspaceF1(pool,task,{runId:f.input.run_id,claimer:f.input.claimer,claimEpoch:f.input.claim_epoch});};
  expect(await blockedProject()).toBe(true);
  const blockedPeer=randomUUID();await pool.query("INSERT INTO tasks(id,project_id,status,task_type,payload) VALUES($1,$2,'in_progress','codex_dev','{}')",[blockedPeer,project]);
  expect(await blockedProject()).toBe(false);await pool.query('DELETE FROM tasks WHERE id=$1',[blockedPeer]);
  // V3 must still use the real F1 authorization and project gate after the empty failed run.
  await pool.query("UPDATE tasks SET status='failed' WHERE id=$1",[f.input.task_id]);
  const empty=await fixture(),emptyTask=(await pool.query('SELECT * FROM tasks WHERE id=$1',[empty.input.task_id])).rows[0];
  const explicit={model:'gpt-6.3-astra',service_tier:'fast'};
  const emptyRequest={...explicit,kind:'coding',area_id:area,project_id:project,request_id:emptyTask.payload.director_request_id,title:'修复 CI 脚本',goal:'修复 CI 脚本问题',depends_on:[]};
  const emptyScope=await resolveF1Scope(pool,emptyRequest,grant),emptyBranch=f1ScopedBranch(emptyRequest,emptyScope);
  const modelSelection={...explicit,reasoning_effort:'high',coding_task_type:'general'};
  const emptyPayload={...emptyTask.payload,...modelSelection,director_request_options:explicit,base_ref:'refs/heads/main',map_scope:['F1'],change_kind:'code',branch:emptyBranch,
   director_coding_scope:emptyScope,director_request_hash:digest(emptyRequest)};
  const {seedMachineResult}=await import('./managed-machine-result-cases.js');
  const emptyRoute={director_model_selection:modelSelection,branch:emptyBranch,base_sha:emptyPayload.base_sha,base_repo:emptyPayload.base_repo,base_ref:emptyPayload.base_ref,director_coding_scope:emptyScope,
   director_machine:await seedMachineResult(pool,emptyRequest,grant,emptyScope,empty.input.task_id)};
  await pool.query('UPDATE tasks SET area_id=$2,project_id=$3,payload=$4,title=$5,description=$6 WHERE id=$1',[empty.input.task_id,area,project,emptyPayload,emptyRequest.title,emptyRequest.goal]);
  await pool.query(`UPDATE work_routing_receipts SET source_id=$2,evidence=$3,anchor_generation=1,router_version='work-router-v1',pipeline='agent_development',
   change_kind='code',impact_contract_required=false,map_scope='["F1"]',map_scope_validation_version='active-business-node-v1' WHERE task_id=$1`,
   [empty.input.task_id,`director:${area}:${project}:${emptyPayload.director_request_id}`,emptyRoute]);
  await pool.query(`UPDATE task_runs SET context=jsonb_set(context,'{coding_launch,branch}',to_jsonb($2::text)),result=jsonb_set(result,'{managed_coding_exit,branch}',to_jsonb($2::text)) WHERE task_id=$1`,[empty.input.task_id,emptyBranch]);
  await pool.query("UPDATE task_events SET payload=jsonb_set(payload,'{branch}',to_jsonb($2::text)) WHERE task_id=$1 AND event_type='managed_coding_exit_reconciled'",[empty.input.task_id,emptyBranch]);
  empty.identity.branch=emptyBranch;const emptyReport=JSON.parse(empty.input.report);Object.assign(emptyReport,{branch:emptyBranch,scope:emptyScope,files:[],pr:{number:7655,head:'5'.repeat(40)}});
  Object.assign(emptyReport.workspace_inspection,{clean:true,head:emptyReport.pr.head});empty.input.report=JSON.stringify(emptyReport);
  const emptyRemote={repo:emptyPayload.base_repo,branch:emptyBranch,base:emptyPayload.base_sha,number:7655,url:`https://github.com/${emptyPayload.base_repo}/pull/7655`,
   head:emptyReport.pr.head,main:'6'.repeat(40),merge_base:'6'.repeat(40),files:[{path:'scripts/ci/run-basic-check.mjs',status:'modified'}]};
  const nextManifest=randomUUID(),nextProjection=randomUUID();
  const nextCapability={...capability,exact_paths:[...capability.exact_paths,'docs/current/CI_PIPELINE.md']};
  const nextBody={capabilities:[nextCapability]},nextDigest=digestMapManifest(nextBody);
  const nextNode={...node,attributes:{...node.attributes,exact_paths:nextCapability.exact_paths}};
  const nextProjectionDigest=digestMapProjection({scope_key:'cecelia',manifest_digest:nextDigest,fact_revisions:{},projector_version:MAP_PROJECTOR_VERSION,nodes:[nextNode],edges:[]});
  await pool.query("UPDATE map_manifest_versions SET status='superseded' WHERE id=$1",[manifest]);
  await pool.query("UPDATE map_projection_runs SET status='superseded' WHERE id=$1",[projection]);
  await pool.query("INSERT INTO map_manifest_versions VALUES($1,'cecelia','active',$2,$3)",[nextManifest,nextBody,nextDigest]);
  await pool.query("INSERT INTO map_projection_runs VALUES($1,'cecelia','active',$2,$3,$4,$5,'{}')",[nextProjection,nextProjectionDigest,nextManifest,nextDigest,MAP_PROJECTOR_VERSION]);
  await pool.query("INSERT INTO map_projection_nodes VALUES($1,$2,'capability','F1','F1','[]',$3)",[nextProjection,nextNode.node_id,nextNode.attributes]);
  const emptyOptions={...empty.options,readPrRemote:async()=>emptyRemote,budget:async()=>({managedCoding:{available:true,max:100,running:0},user:{mode:'individual'}})};
  delete emptyOptions.checkAuthority;delete emptyOptions.projectGate;delete emptyOptions.reserveSeat;
  const {prepareRealIndependentFixture,checkRealIndependentReadiness}=await import('./managed-pr-independent-real-cases.js');
  const prepared=await prepareRealIndependentFixture({pool,taskId:empty.input.task_id,actor:empty.input.claimer});
  const emptyV2=await activateManagedWorkspaceResume({pool,input:empty.input},emptyOptions);expect(emptyV2.status).toBe('accepted');
  const {createRequire:requireCandidate}=await import('node:module');
  const {createFleetWorkerServer:createCandidateServer}=requireCandidate(import.meta.url)('../../../scripts/fleet-worker/fleet-worker.cjs');
  const candidateToken='fixture-candidate-signed-inspect-token-32-bytes';process.env.KERNEL_FLEET_BRIDGE_TOKEN=candidateToken;
  candidateServer=createCandidateServer({machineId:'us-mac-m4',attemptToken:candidateToken,codingRunner:{
   inspect:async identity=>{inspectControl.count++;inspectControl.onInspect?.();if(inspectControl.delay)await new Promise(resolve=>setTimeout(resolve,inspectControl.delay));
    return candidateLive&&!exitedRuns.has(identity.run_id)?{status:'running'}:{status:'exited',exit_code:1,signal:null};}}});
  await new Promise(resolve=>candidateServer.listen(0,'127.0.0.1',resolve));
  await pool.query('UPDATE execution_node_versions SET endpoints=$2 WHERE id=$1',[version,{worker:`http://127.0.0.1:${candidateServer.address().port}`}]);
  await pool.query("INSERT INTO execution_grants VALUES(gen_random_uuid(),$1,'active','harness','codex','team1','managed-coding',ARRAY['perfectuser21/cecelia'],NULL,NULL)",[version]);
  const {directory}=await import('../../execution-directory/directory.js');await directory.refresh({pool});
  const {inspectManagedCodingRun}=await import('../../execution-directory/coding-worker.js');
  expect((await inspectManagedCodingRun({pool,task_id:empty.input.task_id,run_id:emptyV2.run_id,machine_id:'us-mac-m4',account_id:'team1',repo:emptyPayload.base_repo,branch:emptyBranch})).status).toBe('running');
  state.remote=emptyRemote;
  const {checkRealF1Candidate}=await import('./managed-pr-candidate-f1-cases.js');
  await checkRealF1Candidate({pool,f:empty,run:emptyV2.run_id,remote:emptyRemote,version,setLive:value=>{candidateLive=value;}});
  const {checkOpenPrExitRecovery}=await import('./managed-pr-open-exit-cases.js');
  await checkOpenPrExitRecovery({pool,f:empty,run:emptyV2.run_id,remote:emptyRemote,setLive:value=>{candidateLive=value;}});
  const {checkRealCandidateRebind}=await import('./managed-pr-rebind-real-cases.js');
  await checkRealCandidateRebind({pool,f:empty,run:emptyV2.run_id,remote:emptyRemote,options:emptyOptions,report:emptyReport,scope:emptyScope,inspectControl,setExited:(id,value)=>value?exitedRuns.add(id):exitedRuns.delete(id)});
  await checkRealCandidateRebind({pool,f:empty,run:emptyV2.run_id,remote:emptyRemote,options:emptyOptions,report:emptyReport,scope:emptyScope,unreviewed:true,setExited:(id,value)=>value?exitedRuns.add(id):exitedRuns.delete(id)});
  const {checkCandidateRefresh}=await import('./managed-pr-refresh-real-cases.js');
  state.compareFixture=true;try{await checkCandidateRefresh({pool,f:empty,run:emptyV2.run_id,remote:emptyRemote,options:emptyOptions,report:emptyReport,scope:emptyScope,setExited:(id,value)=>value?exitedRuns.add(id):exitedRuns.delete(id)});}finally{state.compareFixture=false;}
  const {checkObservationRetries}=await import('./managed-observation-retry-cases.js');
  const retry=run=>({pool,f:empty,run,remote:emptyRemote,options:emptyOptions,report:emptyReport,exitedRuns});
  state.compareFixture=true;try{await checkObservationRetries(retry(emptyV2.run_id),async (run,checkDelivery)=>checkRealIndependentReadiness({checkDelivery,pool,f:empty,run,remote:emptyRemote,prepared,
   setReal:(on,options)=>{state.useReal=on;state.githubOptions=options;}}));}finally{state.compareFixture=false;}
  const {checkSlowF1Candidate}=await import('./managed-pr-candidate-f1-cases.js');
  await checkSlowF1Candidate({pool,f:empty,run:emptyV2.run_id,remote:emptyRemote,setDelay:value=>{state.delay=value;},setLive:value=>{candidateLive=value;}});
  const emptyExit={...empty.identity,run_id:emptyV2.run_id,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:2,signal:null,
   claimed_by:empty.input.claimer,claimed_at:empty.input.claim_epoch,retry_safe:false,observed_at:new Date().toISOString()};
  await pool.query("UPDATE task_runs SET status='failed',ended_at=now(),error_message='managed_coding_worker_exited',result=$3 WHERE task_id=$1 AND run_id=$2",[empty.input.task_id,emptyV2.run_id,{exit_code:2,managed_coding_exit:emptyExit,artifacts:[]}]);
  await pool.query("INSERT INTO task_events(task_id,event_type,payload) VALUES($1,'managed_coding_exit_reconciled',$2)",[empty.input.task_id,emptyExit]);
  await pool.query("UPDATE tasks SET status='blocked',blocked_reason='managed_coding_worker_exited' WHERE id=$1",[empty.input.task_id]);
  emptyReport.old_run_id=emptyV2.run_id;emptyReport.restore_failure_evidence={schema_version:'managed-restore-failure-evidence/v1',run_id:emptyV2.run_id,
   source_run_id:empty.input.run_id,actor:empty.input.authority_claimer,phase:'workspace_restore',model_started:false,output_produced:false,workspace_clean:true,
   workspace_head:emptyPayload.base_sha,evidence_sha256:'7'.repeat(64)};
  const emptyInput={...empty.input,run_id:emptyV2.run_id,report:JSON.stringify(emptyReport)};
  emptyOptions.inspect=async identity=>({...identity,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:identity.run_id===emptyV2.run_id?2:1,signal:null});
  await pool.query("UPDATE execution_grants SET state='revoked' WHERE node_version_id=$1",[version]);
  await expect(activateManagedWorkspaceResume({pool,input:emptyInput},emptyOptions)).rejects.toBeTruthy();
  await pool.query("UPDATE execution_grants SET state='active' WHERE node_version_id=$1",[version]);
  const emptyV3=await activateManagedWorkspaceResume({pool,input:emptyInput},emptyOptions);expect(emptyV3.status).toBe('accepted');
  await checkRealF1Candidate({pool,f:empty,run:emptyV3.run_id,remote:emptyRemote,version,setLive:value=>{candidateLive=value;}});
  state.compareFixture=true;try{await checkObservationRetries(retry(emptyV3.run_id));}finally{state.compareFixture=false;}
  const {checkNoLeaseDelivery}=await import('./managed-pr-no-lease-cases.js');
  await checkNoLeaseDelivery({pool,f:empty,run:emptyV3.run_id,remote:emptyRemote,setLive:value=>{candidateLive=value;}});
  await pool.query("DELETE FROM execution_grants WHERE node_version_id=$1 AND account_id='team1'",[version]);
  await pool.query("UPDATE tasks SET status='failed' WHERE id=$1",[empty.input.task_id]);await pool.query("UPDATE tasks SET status='blocked' WHERE id=$1",[f.input.task_id]);
  const {updateManagedPrBranch}=await import('../../lib/managed-pr-update.js');
  const originalReport=f.input.report,prReport=JSON.parse(originalReport),head='1'.repeat(40),main='2'.repeat(40);
  Object.assign(prReport,{pr:{number:7654,head},expected_main:main,files:[]});prReport.workspace_inspection.clean=true;prReport.workspace_inspection.head=head;
  f.input.report=JSON.stringify(prReport);
  const github={repo:p.base_repo,branch,base:p.base_sha,number:7654,url:`https://github.com/${p.base_repo}/pull/7654`,head,main,merge_base:main,files:[{path:'scripts/ci/run-basic-check.mjs',status:'modified'}]};
  const updateOptions={...f.options,readPrRemote:async()=>github,submitUpdate:async()=>{throw Error('must not submit');}};
  expect((await updateManagedPrBranch({pool,input:f.input},updateOptions)).status).toBe('up_to_date');
  await pool.query("UPDATE execution_grants SET state='revoked' WHERE node_version_id=$1",[version]);
  await expect(updateManagedPrBranch({pool,input:f.input},updateOptions)).rejects.toBeTruthy();
  await pool.query("UPDATE execution_grants SET state='active' WHERE node_version_id=$1",[version]);f.input.report=originalReport;
  const occupant=randomUUID();await pool.query("INSERT INTO tasks(id,status,task_type,claimed_by) VALUES($1,'queued','codex_dev','capacity-holder')",[occupant]);
  await expect(activateManagedWorkspaceResume({pool,input:f.input},f.options)).rejects.toBeTruthy();
  expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].status).toBe('blocked');
  await pool.query('DELETE FROM tasks WHERE id=$1',[occupant]);
  f.options.budget=async()=>({managedCoding:{available:true,max:100,running:0},user:{mode:'individual'}});
  await pool.query("UPDATE execution_grants SET state='revoked' WHERE node_version_id=$1",[version]);
  await expect(activateManagedWorkspaceResume({pool,input:f.input},f.options)).rejects.toBeTruthy();
  expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].status).toBe('blocked');
  expect(f.calls()).toBe(0);
  await pool.query("UPDATE execution_grants SET state='active' WHERE node_version_id=$1",[version]);
  const peer=randomUUID();await pool.query("INSERT INTO tasks(id,project_id,status,task_type,payload) VALUES($1,$2,'in_progress','codex_dev','{}')",[peer,project]);
  await expect(activateManagedWorkspaceResume({pool,input:f.input},f.options)).rejects.toBeTruthy();
  expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].status).toBe('blocked');
  await pool.query('DELETE FROM tasks WHERE id=$1',[peer]);
  const {createRequire}=await import('node:module');
  const {createFleetWorkerServer}=createRequire(import.meta.url)('../../../scripts/fleet-worker/fleet-worker.cjs');
  const token='fixture-managed-workspace-token-at-least-32-bytes', priorToken=process.env.KERNEL_FLEET_BRIDGE_TOKEN;
  let observed=false, finished=false, startCount=0;
  const server=createFleetWorkerServer({machineId:'us-mac-m4',attemptToken:token,codingRunner:{
   start:async identity=>{startCount++;const {readManagedWorkspaceResume}=await import('../../lib/managed-workspace-resume-read.js');
    const read=await readManagedWorkspaceResume(pool,identity.task_id,identity.run_id);observed=Boolean(read);return {status:'accepted'};},
   inspect:async identity=>finished?({status:'exited',exit_code:identity.run_id===f.input.run_id?1:2,signal:null}):({status:'running'})}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const http=await import('node:http');
  const proxy=http.createServer((incoming,outgoing)=>{
   const upstream=http.request({host:'127.0.0.1',port:server.address().port,path:incoming.url,method:incoming.method,headers:incoming.headers},response=>{
    if(incoming.url==='/coding/runs/start'){response.resume();outgoing.socket.destroy();return;}
    outgoing.writeHead(response.statusCode,response.headers);response.pipe(outgoing);
   });
   upstream.on('error',()=>outgoing.destroy());incoming.pipe(upstream);
  });
  await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  try {
   process.env.KERNEL_FLEET_BRIDGE_TOKEN=token;
   await pool.query('UPDATE execution_node_versions SET endpoints=$2 WHERE id=$1',[version,{worker:`http://127.0.0.1:${proxy.address().port}`}]);
   delete f.options.launch;
   const result=await activateManagedWorkspaceResume({pool,input:f.input},f.options);expect(result.status).toBe('confirmed');expect(observed).toBe(true);
   const saved=(await pool.query('SELECT context FROM task_runs WHERE run_id=$1',[result.run_id])).rows[0];
   expect(saved.context.coding_launch).toMatchObject({schema_version:'fleet-coding-inspect/v1',status:'running',task_id:f.input.task_id,run_id:result.run_id});
   const replay=await activateManagedWorkspaceResume({pool,input:f.input},f.options);expect(replay.replay).toBe(true);expect(startCount).toBe(1);
   finished=true;const {reconcileManagedCodingExit}=await import('../../lib/managed-coding-exit-reconcile.js');
   await pool.query("UPDATE task_events SET event_type='hidden_reservation' WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id]);
   expect((await reconcileManagedCodingExit({pool,taskId:f.input.task_id},{emit:async()=>{}})).status).toBe('unconfirmed');
   await pool.query("UPDATE task_events SET event_type='managed_workspace_resume_reserved' WHERE task_id=$1 AND event_type='hidden_reservation'",[f.input.task_id]);
   expect((await reconcileManagedCodingExit({pool,taskId:f.input.task_id},{emit:async()=>{}})).status).toBe('failed');
   expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[f.input.task_id])).rows[0].status).toBe('blocked');
   const exitEvidence=(await pool.query('SELECT result FROM task_runs WHERE run_id=$1',[result.run_id])).rows[0].result;
   // A late exit may arrive after a terminal task has released its original claim.
   await pool.query("UPDATE task_runs SET status='running',ended_at=NULL,error_message=NULL,result='{}' WHERE run_id=$1",[result.run_id]);
   await pool.query("UPDATE tasks SET status='completed',claimed_by=NULL,claimed_at=NULL WHERE id=$1",[f.input.task_id]);
   const {createPastRunReaper}=await import('../../lib/managed-coding-past-runs.js');
   await pool.query("UPDATE task_events SET event_type='hidden_reservation' WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id]);
   await createPastRunReaper({emit:async()=>{}})(pool);
   expect((await pool.query('SELECT status FROM task_runs WHERE run_id=$1',[result.run_id])).rows[0].status).toBe('running');
   await pool.query("UPDATE task_events SET event_type='managed_workspace_resume_reserved' WHERE task_id=$1 AND event_type='hidden_reservation'",[f.input.task_id]);
   await createPastRunReaper({emit:async()=>{}})(pool);
   expect((await pool.query('SELECT status FROM task_runs WHERE run_id=$1',[result.run_id])).rows[0].status).toBe('failed');
   await pool.query("UPDATE task_runs SET result=$2,error_message='managed_coding_worker_exited' WHERE run_id=$1",[result.run_id,exitEvidence]);
   await pool.query("UPDATE tasks SET status='blocked',claimed_by=$2,claimed_at=$3::timestamptz,blocked_reason='managed_coding_worker_exited' WHERE id=$1",[f.input.task_id,f.input.claimer,f.input.claim_epoch]);
   await pool.query("INSERT INTO execution_grants VALUES(gen_random_uuid(),$1,'active','harness','codex','team1','managed-coding',ARRAY['perfectuser21/cecelia'],NULL,NULL)",[version]);
   const nextReport=JSON.parse(f.input.report);nextReport.old_run_id=result.run_id;
   const nextInput={...f.input,run_id:result.run_id,report:JSON.stringify(nextReport)};delete f.options.inspect;
   await pool.query("UPDATE execution_grants SET state='revoked' WHERE node_version_id=$1 AND account_id='team6'",[version]);
   await expect(activateManagedWorkspaceResume({pool,input:nextInput},f.options)).rejects.toBeTruthy();
   expect((await pool.query('SELECT count(*)::int n FROM task_runs WHERE task_id=$1',[f.input.task_id])).rows[0].n).toBe(2);
   await pool.query("UPDATE execution_grants SET state='active' WHERE node_version_id=$1 AND account_id='team6'",[version]);
   const next=await activateManagedWorkspaceResume({pool,input:nextInput},f.options);expect(next.status).toBe('confirmed');
   const after=(await pool.query('SELECT claimed_by,claimed_at::text AS epoch,result FROM tasks WHERE id=$1',[f.input.task_id])).rows[0];
   expect(after.claimed_by).toBe(f.input.claimer);expect(after.epoch).toBe(f.input.claim_epoch);
   expect(after.result.coding_pathway_selection.actor).toBe(f.input.claimer);
   expect((await pool.query("SELECT count(*)::int n FROM task_events WHERE task_id=$1 AND event_type='managed_workspace_resume_reserved'",[f.input.task_id])).rows[0].n).toBe(2);
   // e37: legacy serial scope has no frozen paths and no base_ref; only a clean workspace is admissible.
   await pool.query("UPDATE tasks SET status='failed' WHERE id=$1",[f.input.task_id]);
   const serial=await fixture(),serialScope={status:'serial',resolver:'director-exact-scope-v1',gap:'request_binding_missing',map_node:'F1'};
   const serialRow=(await pool.query('SELECT * FROM tasks WHERE id=$1',[serial.input.task_id])).rows[0];
   const serialPayload={...serialRow.payload,director_coding_scope:serialScope,change_kind:null};
   serialPayload.director_request_hash=digest({kind:'coding',area_id:area,project_id:project,request_id:serialPayload.director_request_id,
     title:serialRow.title,goal:serialRow.description,depends_on:serialPayload.depends_on});
   const serialEvidence={branch:serialPayload.branch,base_sha:serialPayload.base_sha,director_coding_scope:serialScope,
    director_machine:{request_hash:serialPayload.director_request_hash,task_id:serial.input.task_id,request_id:serialPayload.director_request_id,area_id:area,project_id:project}};
   await pool.query('UPDATE tasks SET area_id=$2,project_id=$3,payload=$4 WHERE id=$1',[serial.input.task_id,area,project,serialPayload]);
   await pool.query(`UPDATE work_routing_receipts SET source_id=$2,evidence=$3,router_version='work-router-v1',pipeline='agent_development',
    impact_contract_required=false,map_scope_validation_version='active-business-node-v1' WHERE task_id=$1`,
    [serial.input.task_id,`director:${area}:${project}:${serialPayload.director_request_id}`,serialEvidence]);
   const sr=JSON.parse(serial.input.report);sr.scope=serialScope;sr.files=[];sr.workspace_inspection.clean=true;serial.input.report=JSON.stringify(sr);
   serial.options.budget=async()=>({managedCoding:{available:true,max:100,running:0},user:{mode:'individual'}});
   delete serial.options.checkAuthority;delete serial.options.projectGate;delete serial.options.reserveSeat;delete serial.options.launch;
   const conflict=randomUUID();await pool.query("INSERT INTO tasks(id,project_id,status,task_type,payload) VALUES($1,$2,'in_progress','codex_dev','{}')",[conflict,project]);
   await expect(activateManagedWorkspaceResume({pool,input:serial.input},serial.options)).rejects.toBeTruthy();
   expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[serial.input.task_id])).rows[0].status).toBe('blocked');
   await pool.query('DELETE FROM tasks WHERE id=$1',[conflict]);
   await pool.query("UPDATE execution_grants SET state='revoked' WHERE node_version_id=$1",[version]);
   await expect(activateManagedWorkspaceResume({pool,input:serial.input},serial.options)).rejects.toBeTruthy();
   expect((await pool.query('SELECT status FROM tasks WHERE id=$1',[serial.input.task_id])).rows[0].status).toBe('blocked');
   await pool.query("UPDATE execution_grants SET state='active' WHERE node_version_id=$1",[version]);
   const unsafe=JSON.parse(serial.input.report);unsafe.files=[{path:'src/example.js',sha256:'b'.repeat(64),mode:'100644'}];unsafe.workspace_inspection.clean=false;
   await expect(activateManagedWorkspaceResume({pool,input:{...serial.input,report:JSON.stringify(unsafe)}},serial.options)).rejects.toBeTruthy();
   const srResult=await activateManagedWorkspaceResume({pool,input:serial.input},serial.options);expect(srResult.status).toBe('confirmed');
   const srTask=(await pool.query('SELECT status,claimed_by FROM tasks WHERE id=$1',[serial.input.task_id])).rows[0];
   expect(srTask).toEqual({status:'in_progress',claimed_by:serial.input.claimer});
  } finally {if(priorToken===undefined)delete process.env.KERNEL_FLEET_BRIDGE_TOKEN;else process.env.KERNEL_FLEET_BRIDGE_TOKEN=priorToken;
   await new Promise(resolve=>proxy.close(resolve));await new Promise(resolve=>server.close(resolve));}
 } finally {if(candidateServer)await new Promise(resolve=>candidateServer.close(resolve));
  if(oldCandidateToken===undefined)delete process.env.KERNEL_FLEET_BRIDGE_TOKEN;else process.env.KERNEL_FLEET_BRIDGE_TOKEN=oldCandidateToken;
  if(oldRoutes===undefined)delete process.env.DIRECTOR_PROJECT_ROUTES;else process.env.DIRECTOR_PROJECT_ROUTES=oldRoutes;
  if(oldWrite===undefined)delete process.env.DIRECTOR_INTAKE_WRITE;else process.env.DIRECTOR_INTAKE_WRITE=oldWrite;}
},120000);
