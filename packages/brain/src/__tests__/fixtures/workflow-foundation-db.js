import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {releaseEvidenceDatabase} from './release-evidence-db.js';
import {migrationSql,migrationTable,withLegacyNames} from './minimum-definition-schema.js';
import {prepareDefinitionFreeze,FREEZE_PROTOCOL} from '../../workflow-authoring/freeze.js';
import {registerWorkflow,registrationDigest} from '../../workflow-authoring/registration.js';

export const FOUNDATION_FIXTURE_REPO='perfectuser21/cecelia';
export const FOUNDATION_FIXTURE_REVISION='b'.repeat(40);
const hash=value=>createHash('sha256').update(value).digest('hex');
const brain=fileURLToPath(new URL('../../../',import.meta.url));
const fixtureDir=path.join(brain,'scripts/smoke/fixtures/commander-foundation');

// 在私有空schema用仓库真实表迁移建账，不依赖开发机public库已有结构。
async function addFoundationTaskSchema(db){
 await db.query(migrationTable('197_system_registry.sql','system_registry'));
 await db.query(migrationTable('245_add_callback_retry_count_kr_progress_pct.sql','callback_queue'));
 await db.query(migrationTable('395_workbench_projection.sql','projection_commands'));
 for(const [file,table] of [['283_skill_registry_and_journey_step_links.sql','skill_registry'],['000_base_schema.sql','cecelia_events'],['268_task_events.sql','task_events'],['065_device_locks.sql','device_locks'],['553_task_leases_device_pools.sql','task_leases']])await db.query(migrationTable(file,table));
 await db.query(migrationSql('413_work_routing_receipts.sql'));
 await db.query('CREATE TABLE initiative_runs(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),current_task_id uuid,orchestrator_version text)');
 await db.query(migrationTable('409_harness_gap_ledger.sql','harness_gaps'));
 await db.query(migrationTable('237_harness_v2_task_dependencies.sql','task_dependencies'));
 await db.query('ALTER TABLE task_dependencies ADD COLUMN status text DEFAULT \'satisfied\'');
 await db.query(migrationTable('007_pending_actions.sql','pending_actions'));
 await db.query('ALTER TABLE pending_actions ADD COLUMN signature text');
 await db.query(migrationSql('465_work_routing_receipt_supersession.sql'));
 await db.query('ALTER TABLE work_routing_receipts ADD COLUMN IF NOT EXISTS map_scope_validation_version text,ADD COLUMN IF NOT EXISTS direct_contract_seed jsonb,ADD COLUMN IF NOT EXISTS audio_source_plan_id uuid');
 // 本夹具只读取旧接力状态，不启动旧Harness。
 await db.query(`ALTER TABLE tasks ADD COLUMN IF NOT EXISTS task_type text, ADD COLUMN IF NOT EXISTS location text,
  ADD COLUMN IF NOT EXISTS trigger_source text,ADD COLUMN IF NOT EXISTS domain text,ADD COLUMN IF NOT EXISTS okr_initiative_id uuid,
  ADD COLUMN IF NOT EXISTS ability_id uuid,ADD COLUMN IF NOT EXISTS blocked_at timestamptz,ADD COLUMN IF NOT EXISTS prd_content text,
  ADD COLUMN IF NOT EXISTS execution_profile text,ADD COLUMN IF NOT EXISTS owner_role text,ADD COLUMN IF NOT EXISTS delivery_type text,
  ADD COLUMN IF NOT EXISTS created_by text,ADD COLUMN IF NOT EXISTS dept text,ADD COLUMN IF NOT EXISTS phase text,
  ADD COLUMN IF NOT EXISTS executor_kind text,ADD COLUMN IF NOT EXISTS parent_task_id uuid,ADD COLUMN IF NOT EXISTS sequence_no integer,
  ADD COLUMN IF NOT EXISTS kind text,ADD COLUMN IF NOT EXISTS tenant_id text,ADD COLUMN IF NOT EXISTS blocked_reason text,ADD COLUMN IF NOT EXISTS blocked_detail jsonb,
  ADD COLUMN IF NOT EXISTS notion_props jsonb,ADD COLUMN IF NOT EXISTS pr_url text,
  ADD COLUMN IF NOT EXISTS result jsonb,ADD COLUMN IF NOT EXISTS claimed_by text,ADD COLUMN IF NOT EXISTS claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS status_history jsonb DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS error_message text,ADD COLUMN IF NOT EXISTS summary text,ADD COLUMN IF NOT EXISTS blocked_until timestamptz,ADD COLUMN IF NOT EXISTS notion_synced_at timestamptz,ADD COLUMN IF NOT EXISTS driver_heartbeat_at timestamptz`);
}

/** 隔离协议夹具：定义来源/CI报告是合成的，执行产物、PG、DBOS和宿主是真实的。 */
export async function workflowFoundationDatabase({scenario='healthy',playbook,workflowKey,directInput,readonlyVerification=false,
 verificationStep='verify_private_playback',nativeChallenge=false,nativeProvider='codex',nativeModel='fixture-model',nativeWorkflowText,nativeTimeoutMs=45000,nativeActivityKeys=['digest'],nativeFinalizer=false,nativeVerifier=true,managedBinding=false,apiActivity=false,apiReject=false,sharedDatabase,revision=FOUNDATION_FIXTURE_REVISION}={}){
 const base=sharedDatabase ? {db:sharedDatabase.pool,schema:sharedDatabase.schema,close:async()=>{}} : await releaseEvidenceDatabase(),f={...base,pool:base.db},root=fs.mkdtempSync(path.join(os.tmpdir(),'foundation-registration-'));
 const repo=readonlyVerification?'perfectuser21/zenithjoy-workspace':FOUNDATION_FIXTURE_REPO;
 const dbosSchema=`foundation_dbos_${randomUUID().replaceAll('-','')}`;
 let closed=false;
 try{
  if (!sharedDatabase) {
   await addFoundationTaskSchema(f.pool);
   await f.pool.query(fs.readFileSync(path.join(brain,'migrations/558_commander_activity_actions.sql'),'utf8'));
   await f.pool.query(fs.readFileSync(path.join(brain,'migrations/559_commander_activity_attempts.sql'),'utf8'));
  }
  if(readonlyVerification)await withLegacyNames(f.pool,async()=>{
   for(const file of ['514_span_occurrences.sql','516_span_definition_provenance.sql'])
    await f.pool.query(fs.readFileSync(path.join(brain,'migrations',file),'utf8'));
  });
  const cap=randomUUID(),vs=randomUUID(),task=randomUUID(),key=workflowKey??`foundation_${cap.slice(0,8)}`;
  await f.pool.query("INSERT INTO value_streams(id,name) VALUES($1,'隔离Foundation价值流')",[vs]);
  await f.pool.query("INSERT INTO capabilities(id,name,parent_journey_id,status) VALUES($1,'隔离Foundation能力',$2,'active')",[cap,vs]);
  await f.pool.query("INSERT INTO tasks(id,title,status,task_type,payload) VALUES($1,'隔离冻结登记','in_progress','research',$2)",[task,{workflow_authoring:true}]);
  const businessProperties=key==='douyin_video_processing'?{source_run:{type:'string'}}:{keyword:{type:'string'},max_candidates:{type:'integer'}};
  const inputSchema={type:'object',properties:{label:{type:'string'},...(directInput?{business:{type:'object',properties:businessProperties,required:Object.keys(businessProperties)}}:{})},required:['label'],additionalProperties:false};
  const activity=(key,order)=>({key,order,budget:{max_duration_s:15,heartbeat_s:1},acceptance:{description:'真实读回base=21或answer=42'},
   failure:{empty_ok:[],retryable:[],fatal:['error'],needs_human:{cases:['unknown']}},
   runtime:{phase:'source',protocol:'json-stdio-v1',entry:'work.mjs',argv:[key],executor_kind:'code'}});
  const contract={workflow:key,goal:'先写base=21，再交answer=42，逐项真实读回',activities:[activity('prepare',1),activity('double',2)]};
  const sourceFiles=Object.fromEntries(['adapter.mjs','work.mjs','commander.mjs','skill.txt'].map(name=>[name,fs.readFileSync(path.join(fixtureDir,name),'utf8')]));
  const sampleDir='tests/fixtures/foundation-hash-challenge';
  const workflowSkill='fixture/workflow/SKILL.md',digestSkill='fixture/activity/SKILL.md';
  const verifier=sampleDir+'/verify.mjs';
  if(nativeChallenge){
   for(const name of Object.keys(sourceFiles)) delete sourceFiles[name];
   // 这两段为注册协议的合成输入。真实主子执行单独读取中央仓已验证的投影。
   for(const [file,name] of [[workflowSkill,'workflow'],[digestSkill,'activity']]){
    sourceFiles[file]=['---','name: fixture-'+name,'version: 1.0.0','---','协议输入 '+key+'/'+name].join('\n');
   }
   if(nativeWorkflowText!==undefined)sourceFiles[workflowSkill]=nativeWorkflowText;
   if(nativeVerifier)sourceFiles[verifier]=fs.readFileSync(path.resolve(brain,'../..',verifier),'utf8');
   contract.goal='根据任务的挑战值交出摘要';
   contract.activities=nativeActivityKeys.map((key,index)=>({...activity(key,index+1),acceptance:{description:'独立读回本次挑战的 SHA-256'},runtime:{phase:nativeFinalizer&&index===nativeActivityKeys.length-1?'finalize':'source',protocol:'json-stdio-v1',entry:'codex-workflow-parent.mjs',executor_kind:'agent'}}));
   inputSchema.properties={challenge:{type:'string'}};
   inputSchema.required=['challenge'];
  }
  if(apiActivity){
   for(const name of Object.keys(sourceFiles))delete sourceFiles[name];
   sourceFiles[workflowSkill]='---\nname: fixture-commander\nversion: 1.0.0\ndescription: 派发摘要活动并核对验收结果\n---\n按合同派发 digest。独立检查通过后完成流程，未通过则暂停。';
   sourceFiles['tool.mjs']="import fs from 'node:fs';fs.appendFileSync('effects','x');console.log(JSON.stringify({state:'terminal'}));";
   sourceFiles['check.mjs']=`import fs from 'node:fs';let s='';for await(const d of process.stdin)s+=d;const r=JSON.parse(s),ok=r.phase==='start'||(!${apiReject}&&fs.readFileSync('effects','utf8')==='x');console.log(JSON.stringify({identity:Object.fromEntries(['task_id','run_id','run_tag','workflow','activity','attempt'].map(k=>[k,r[k]])),nonce:r.nonce,outcome:ok?'passed':'failed',retryable:false,external_effect:'known',checks:r.checks.map(id=>({id,status:ok?'passed':'failed',expected:'accepted',actual:ok?'accepted':'rejected',reason:'fixture-check',evidence:[{source:'fixture-product',observation:{verified:ok}}]})),output:{verified:42}}));`;
   sourceFiles[digestSkill]='---\nname: fixture-activity\nversion: 1.0.0\n---\n调用已登记 diagnostic 工具一次，输出 JSON 提案。';sourceFiles['tools.txt']='只调用已登记的 diagnostic 工具。';
   contract.goal='执行并独立验证工具动作';contract.activities=[{...activity('digest',1),budget:{max_duration_s:Math.min(120,Math.max(15,Math.floor(nativeTimeoutMs/1000)-30)),heartbeat_s:1},
    acceptance:{description:'独立读回工具效果',document:{required_host_tools:['diagnostic']}},
    runtime:{phase:'source',protocol:'json-stdio-v1',entry:'tool.mjs',executor_kind:'agent'}}];
  }
  if(managedBinding)inputSchema.properties.binding_key={type:'string'};
  const files=Object.fromEntries(Object.entries(sourceFiles).map(([name,text])=>[name,hash(text)]));
  const profileDocument=apiActivity?JSON.stringify({schema_version:1,contract,profile:{files,
   commander:{provider:'openai_agents',model:nativeModel},skill_runtime:{workflow_skill:workflowSkill,control_dir:'control',tools:'tools.txt',activity_provider:'openai_agents',tool_isolation:'registered_only',
    host_tools:{command:'@node',entry:'tool.mjs',kinds:['diagnostic'],timeout_ms:2000,response_paths:['state']},
    activities:{digest:{skill:digestSkill,capability_kinds:['diagnostic'],checker:{command:'@node',entry:'check.mjs',start_checks:['authority'],required_checks:['product']}}}}}}):nativeChallenge?JSON.stringify({schema_version:1,contract,profile:{
   commander:nativeProvider==='openai_agents'?{provider:'openai_agents',model:nativeModel}:{provider:'codex'},files,workflow_agent:{workflow_skill:workflowSkill,support_files:[digestSkill],...(nativeVerifier?{result_verifier:verifier}:{})},
  }}):JSON.stringify({schema_version:1,contract,...(playbook===undefined?{}:{playbook}),profile:{adapter:'adapter.mjs',files,commander:{provider:'adapter'},scenario,realAgent:false}});
  sourceFiles['profile.json']=profileDocument;
  const runtime={kind:'commander-foundation-v1',profile_ref:{repo,path:'profile.json',revision:revision,digest:`sha256:${hash(profileDocument)}`},timeout_ms:nativeTimeoutMs,...(nativeTimeoutMs>60000?{commander_timeout_ms:nativeTimeoutMs}:{}),...(nativeFinalizer?{cleanup_timeout_ms:10000}:{}),input_schema:inputSchema};
  const binding=name=>({kind:'code',repo,path:name,revision:'contract'});
  const definition={key,name:'隔离Foundation样例',capability_id:cap,channel:'internal',form:'code',version:'1.0.0',
   source:{repo,ref:'workflow.json',revision:revision},runtime,
   activities:contract.activities.map((a,index)=>({key:a.key,name:a.key,executor_kind:'code',acceptance:[a.acceptance.description],
    implementation:{...binding('work.mjs'),ref:'work.mjs',version:'1.0.0'},
    ...(index===0?{implementation_bindings:Object.keys(sourceFiles).filter(name=>name!=='work.mjs').map(binding)}:{})}))};
  if(nativeChallenge||apiActivity){
   const skill=randomUUID();
   await f.pool.query("INSERT INTO skill_registry(id,name,status,location) VALUES($1,$2,'active',$3)",[skill,key+'-digest',digestSkill]);
   definition.activities=contract.activities.map(({key,acceptance},index)=>({key,name:key==='digest'?'计算摘要':key,executor_kind:'agent',acceptance:[acceptance.description],
    implementation:{kind:'skill',skill_id:skill,version:'1.0.0',repo,ref:digestSkill,path:digestSkill,revision:'contract'},
    ...(index===0?{implementation_bindings:Object.keys(sourceFiles).map(name=>({...binding(name),kind:name.endsWith('/SKILL.md')?'skill':'code'}))}:{})}));
  }
  if(readonlyVerification){
   const skill=randomUUID(),provider='services/phone-adb-controller/standalone-bilibili-verify.mjs';
   await f.pool.query("INSERT INTO skill_registry(id,name,status,location) VALUES($1,'android-bilibili-verify-existing','active',$2)",[skill,provider]);
   sourceFiles[provider]='export const verifyExisting = () => null;\n';
   definition.runtime={skill_id:skill,entrypoint:'verify_existing'};
   definition.activities=[{...definition.activities[0],key:'verify_existing',
    implementation_bindings:Object.keys(sourceFiles).filter(name=>name!=='work.mjs').map(binding)}];
   if(verificationStep)definition.activities[0].steps=[{
    key:verificationStep,name:'读回私密作品的完整播放',order:1,
    dod:{mode:'hard',readback:{type:'metric',key:'private_playback_verified',expect:{op:'==',value:1}}},
   }];
  }
  const reader=async s=>{
   if(s.repo!==repo||s.revision!==revision)throw Error('fixture_source_unknown');
   if(s.path==='workflow.json')return JSON.stringify(Object.fromEntries(Object.entries(definition).filter(([k])=>k!=='source')));
   if(s.path==='.skills-source.json')return null;
   if(!Object.hasOwn(sourceFiles,s.path))throw Error('fixture_file_unknown');return sourceFiles[s.path];
  };
  const bundleRoot=path.join(root,'bundles'),bundle=path.join(bundleRoot,repo,revision),stateRoot=path.join(root,'state');
  fs.mkdirSync(bundle,{recursive:true});fs.mkdirSync(stateRoot,{recursive:true});
  for(const [name,text] of Object.entries(sourceFiles)){
   const artifact=path.join(bundle,name);
   fs.mkdirSync(path.dirname(artifact),{recursive:true});
   fs.writeFileSync(artifact,text);
  }
  async function register(d=definition){
   const proof=await prepareDefinitionFreeze(d,{readFile:reader,readBusinessFile:reader});
   const db=await f.pool.connect();try{
    await db.query('BEGIN');
    const receipt=await registerWorkflow(db,d,{registrationProtocol:FREEZE_PROTOCOL,definitionSha256:registrationDigest(d),freezeProof:proof,taskId:task,operation:'create'});
    await db.query('UPDATE tasks SET result=$2 WHERE id=$1',[task,{workflow_authoring:{outputs:{register:receipt}}}]);
    await db.query('COMMIT');return receipt;
   }catch(error){await db.query('ROLLBACK');throw error;}finally{db.release();}
  }
  async function releaseSpec(receipt){
   const workflow=(await f.pool.query('SELECT * FROM workflow_definition_versions WHERE id=$1',[receipt.current_definition_version_id])).rows[0];
   const activities=(await f.pool.query('SELECT * FROM activity_definition_versions WHERE id=ANY($1::uuid[])',[workflow.payload.activities.map(r=>r.activity_version_id)])).rows;
   const components=[{kind:'repo',repo,revision:revision},...Object.entries(sourceFiles).map(([name,text])=>({kind:name.endsWith('/SKILL.md')?'skill':'code',repo,revision:revision,path:name,digest:`sha256:${hash(text)}`}))];
   const report=syntheticCiReport(workflow,activities,cap,repo,revision),ciReceipt={schema_version:1,actor:'implementation_ci_gate',source:report.source,report_sha256:hash(JSON.stringify(report)),verdict:'PASS',scope:'regression_tests',business_runtime_status:'not_evaluated',assertions:report.required_assertions.map(a=>({assertion_ref:a.assertion_ref,source_repo:repo,source_revision:revision,source_bindings:a.source_bindings,test_sha256:'f'.repeat(64),exit_code:0,error:null,signal:null}))};
   return {release_key:`foundation-fixture-${randomUUID()}`,environment:'scratch',target:`fixture-host/${key}`,actor:'test:foundation',workflows:[{workflow_definition_version_id:workflow.id,payload_sha256:workflow.payload_sha256}],components,ci_evidence:[{report,receipt:ciReceipt,evidence_ref:'fixture:synthetic-ci-protocol-not-production-evidence'}]};
  }
  return {...f,root,dbosSchema,brain,key,task,cap,definition,profileDocument,bundleRoot,bundle,stateRoot,register,releaseSpec,
   async close(){if(closed)return;closed=true;try{await f.pool.query(`DROP SCHEMA IF EXISTS ${dbosSchema} CASCADE`);}finally{try{await f.close();}finally{fs.rmSync(root,{recursive:true,force:true});}}}};
 }catch(error){try{await f.close();}finally{fs.rmSync(root,{recursive:true,force:true});}throw error;}
}

// 此报告只为发布协议的正/反例提供完整固定身份；不声称在GitHub跑过业务CI。
function syntheticCiReport(workflow,activities,capabilityId,repo,head){
 const base='a'.repeat(40),h='c'.repeat(64);
 const source={repo,base_revision:base,head_revision:head,changed_files:[{path:'profile.json',status:'modified'}]};
 const evidence=revision=>({revision,graph_snapshot:{digest:h,source_revision:revision},projection:{projection_run_id:randomUUID(),manifest_version_id:randomUUID(),projection_digest:h,manifest_digest:h},gaps:[],traversal:{truncated:false},definition_versions:{workflows:[workflow],activities},file_coverage:[{change_index:0,path:'profile.json',matched_paths:['profile.json'],truncated:false}]});
 return {mapping_status:'verified',truncated:false,gaps:[],source,base:evidence(base),head:evidence(head),unclaimed_paths:[],
  affected_usages:activities.map(a=>({evidence:[{capability_id:capabilityId,activity_id:a.activity_id,assertion_step_ids:[null]}]})),
  required_assertions:activities.map(a=>({assertion_ref:'tests/foundation-protocol.test.js',source_repo:repo,source_bindings:[{capability_id:capabilityId,activity_id:a.activity_id}]}))};
}
