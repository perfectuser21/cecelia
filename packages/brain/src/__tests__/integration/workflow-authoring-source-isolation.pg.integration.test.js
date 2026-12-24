import express from 'express';
import request from 'supertest';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createWorkflowAuthoringRouter} from '../../routes/workflow-authoring.js';
import {createLocalWorkspaceMainVerifier,fixedLocalSourceOptions} from '../../../../../scripts/ci/fixed-local-git.mjs';
import {afterEach,it,expect} from 'vitest';
import {randomUUID} from 'node:crypto';
import {implementationImpactDatabase,IMPACT_REPO} from '../fixtures/implementation-impact-db.js';
import {migrationTable} from '../fixtures/minimum-definition-schema.js';
import {registerWorkflow,registrationDigest} from '../../workflow-authoring/registration.js';
import {prepareDefinitionFreeze} from '../../workflow-authoring/freeze.js';
import {exportImplementationSnapshot} from '../../lib/implementation-ci-snapshot.js';
let f;
afterEach(async()=>{await f?.close();f=null;});
async function internalDefinition(){
  f=await implementationImpactDatabase();const db=f.db,cap=randomUUID(),skill=randomUUID();
  await db.query(migrationTable('283_skill_registry_and_journey_step_links.sql','skill_registry'));
  await db.query("INSERT INTO capabilities(id,name,parent_journey_id,status) VALUES($1,'内部监控',$2,'active')",[cap,f.ids.valueStream]);
  await db.query("INSERT INTO skill_registry(id,name,location,status) VALUES($1,'commander','/skills/commander/SKILL.md','active')",[skill]);
  const d={key:'workflow_report.internal',name:'内部报告',capability_id:cap,channel:'internal',form:'code',version:'1.0.0',
    source:{repo:IMPACT_REPO,ref:'commander/contracts/report.json',revision:'a'.repeat(40)},runtime:{skill_id:skill,entrypoint:'commander'},
    activities:[{key:'read',name:'读回',executor_kind:'code',acceptance:['报告真实'],implementation:{kind:'code',ref:'src/report.js',version:'1.0.0',repo:IMPACT_REPO,path:'src/report.js',revision:'contract'}}]};
  return d;
}
async function registerInternal(){
  const definition=await internalDefinition();
  f.definition=definition;
  return save(f.definition);
}
async function save(d,options={},freezeOptions){
  const db=f.db;
  const {source,...doc}=d,proof=await prepareDefinitionFreeze(d,freezeOptions??{readFile:async s=>s.path===source.ref?JSON.stringify(doc):'export const ready=true;'});
  await db.query('BEGIN');
  try{const receipt=await registerWorkflow(db,d,{registrationProtocol:'definition-freeze-v1',freezeProof:proof,definitionSha256:registrationDigest(d),...options});await db.query('COMMIT');return receipt;}
  catch(error){await db.query('ROLLBACK');throw error;}
}
it('同仓显式authoring JSON登记不污染原YAML同步和原scope发布快照',async()=>{
  const internal=await registerInternal();
  await expect(f.sync('a'.repeat(40))).resolves.toBeUndefined();
  const snapshot=await exportImplementationSnapshot(f.db,{scope:'phones',repo:IMPACT_REPO,revision:'a'.repeat(40)});
  expect(snapshot.status,JSON.stringify(snapshot.gaps)).toBe('verified');expect(snapshot.definitions.workflows).toHaveLength(2);
  expect(snapshot.definitions.workflows.some(w=>w.workflow_id===internal.workflow_id)).toBe(false);
  const frozen=(await f.db.query('SELECT * FROM workflow_definition_versions WHERE id=$1',[internal.current_definition_version_id])).rows[0];
  expect(frozen.payload.registration_protocol).toBe('definition-freeze-v1');
  expect((await f.db.query('SELECT current_definition_version_id FROM workflows WHERE id=$1',[internal.workflow_id])).rows[0].current_definition_version_id).toBe(frozen.id);
  expect(Number((await f.db.query('SELECT contract_sync_revision FROM workflows WHERE id=$1',[internal.workflow_id])).rows[0].contract_sync_revision)).toBe(0);
});
it('未被显式冻结协议登记的坏JSON来源仍拒绝，不能把null当免责',async()=>{
  await registerInternal();
  await f.db.query("INSERT INTO workflows(key,name,capability_id,channel,source_repo,source_path,status) VALUES('unknown.internal','未知坏来源',$1,'internal',$2,'unknown.json','active')",[f.capabilities[0],IMPACT_REPO]);
  await expect(f.sync('a'.repeat(40))).rejects.toThrow(/来源路径映射无效: unknown.internal/);
});
it.each(['source_path','current_definition_version_id'])('协议标记不能掩盖已漂移的authoring %s',async field=>{
  const internal=await registerInternal();
  await f.db.query(`UPDATE workflows SET ${field}=$2 WHERE id=$1`,[internal.workflow_id,field==='source_path'?'wrong.json':null]);
  await expect(f.sync('a'.repeat(40))).rejects.toThrow(/来源路径映射无效: workflow_report.internal/);
});

it('Workspace 未改合同同版更新至后继 main，重新冻结实际绑定并拒绝过期并发',async()=>{
  const first=await registerInternal();

  const old=f.definition;
  const next={...old,source:{...old.source,revision:'b'.repeat(40)}};
  const update={operation:'update',workflowId:first.workflow_id,expectedVersion:first.version,
    expectedDefinitionVersionId:first.current_definition_version_id,expectedSourceCommit:old.source.revision,
    verifyWorkspaceMain:async({previous,revision})=>previous===old.source.revision&&revision===next.source.revision};
  await expect(save(old,{operation:'create'})).resolves.toMatchObject({replayed:true,current_definition_version_id:first.current_definition_version_id});
  const second=await save(next,update);
  await f.db.query('ALTER TABLE tasks ADD COLUMN IF NOT EXISTS result jsonb');
  await f.db.query(`INSERT INTO tasks(title,status,payload,result) VALUES('旧回执','completed','{"workflow_authoring":true}',$1)`,
    [{workflow_authoring:{outputs:{register:first}}}]);
  await expect(save(old,{operation:'create'})).rejects.toMatchObject({code:'workflow_version_conflict'});
  await expect(save(old,{...update,expectedSourceCommit:next.source.revision,
    expectedDefinitionVersionId:second.current_definition_version_id})).rejects.toMatchObject({code:'workflow_version_conflict'});
  await expect(save(old,{registrationProtocol:undefined})).rejects.toMatchObject({code:'workflow_ownership_conflict'});
  expect(second.replayed).toBe(false);
  expect(second.current_definition_version_id).not.toBe(first.current_definition_version_id);
  expect(second.activity_ids).toEqual(first.activity_ids);
  await expect(save(next,update)).rejects.toMatchObject({code:'workflow_version_conflict'});
  const {rows}=await f.db.query(`SELECT w.version,v.id,v.source_commit,v.payload->'contract' AS contract,
    a.source_commit AS implementation,a.payload->'implementation_bindings' AS bindings
    FROM workflows w JOIN workflow_definition_versions v ON v.id=w.current_definition_version_id
    JOIN workflow_activity_refs r ON r.workflow_id=w.id AND r.active
    JOIN activity_definition_versions a ON a.id=r.activity_definition_version_id WHERE w.id=$1`,[first.workflow_id]);
  expect(rows).toEqual([{version:first.version,id:second.current_definition_version_id,contract:next,
    source_commit:next.source.revision,implementation:next.source.revision,
    bindings:[expect.objectContaining({status:'verified',revision:next.source.revision})]}]);
});

it('同版刷新拒绝正文、归属、预期和主线漂移，保留消费者保护',async()=>{
  const first=await registerInternal(),old=f.definition;
  const next={...old,source:{...old.source,revision:'b'.repeat(40)}};
  const update={operation:'update',workflowId:first.workflow_id,expectedVersion:first.version,
    expectedDefinitionVersionId:first.current_definition_version_id,expectedSourceCommit:old.source.revision,
    verifyWorkspaceMain:async()=>true};
  for(const overrides of [{expectedVersion:'0.9.0'},{expectedDefinitionVersionId:randomUUID()},
    {expectedSourceCommit:'c'.repeat(40)},{verifyWorkspaceMain:async()=>false}]){
    await expect(save(next,{...update,...overrides})).rejects.toMatchObject({code:'workflow_version_conflict'});
  }
  await expect(save({...next,activities:[{...old.activities[0],acceptance:['改变验收']}]},update))
    .rejects.toMatchObject({code:'workflow_version_conflict'});
  await expect(save({...next,source:{...next.source,ref:'other.json'}},update))
    .rejects.toMatchObject({code:'workflow_ownership_conflict'});
  await expect(save(next,{...update,workflowId:randomUUID()})).rejects.toMatchObject({code:'workflow_ownership_conflict'});
  await expect(save({...next,source:{...next.source,repo:'perfectuser21/cecelia'},
    activities:next.activities.map(a=>({...a,implementation:{...a.implementation,repo:'perfectuser21/cecelia'}}))},update))
    .rejects.toMatchObject({code:'workflow_ownership_conflict'});
  await f.db.query("UPDATE workflows SET source_workflow='legacy' WHERE id=$1",[first.workflow_id]);
  await expect(save(next,update)).rejects.toMatchObject({code:'workflow_ownership_conflict'});
  await f.db.query('UPDATE workflows SET source_workflow=NULL WHERE id=$1',[first.workflow_id]);
  await f.db.query(`INSERT INTO workflow_activity_refs(workflow_id,slot_key,activity_id,sequence_no,source_ref,source_commit,active)
    VALUES($1,'consumer',$2,99,'consumer.json',$3,true)`,[f.ids.keyword,first.activity_ids[0],old.source.revision]);
  await expect(save(next,update)).rejects.toMatchObject({code:'activity_consumers_require_validation'});
  expect((await f.db.query('SELECT current_definition_version_id FROM workflows WHERE id=$1',[first.workflow_id])).rows[0]
    .current_definition_version_id).toBe(first.current_definition_version_id);
});

it('真实 HTTP 更新经六阶段校验新 Git 主线，未独立验收不能登记',async({onTestFinished})=>{
  const root=mkdtempSync(join(tmpdir(),'workspace-main-'));
  onTestFinished(()=>rmSync(root,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',['-C',root,'-c','user.name=fixture','-c','user.email=test@example.org',
    '-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{encoding:'utf8',env:{PATH:process.env.PATH,HOME:root,GIT_CONFIG_NOSYSTEM:'1'}}).trim();
  git('init','-q','-b','main');
  const {source,...doc}=await internalDefinition();
  mkdirSync(join(root,'commander/contracts'),{recursive:true});
  mkdirSync(join(root,'src'));
  writeFileSync(join(root,source.ref),JSON.stringify(doc));
  writeFileSync(join(root,'src/report.js'),'export const ready=true;');
  git('add','.');
  git('commit','-qm','初始');
  source.revision=git('rev-parse','HEAD');
  const freezeOptions=fixedLocalSourceOptions(root,IMPACT_REPO,{verifyWorkspaceMain:createLocalWorkspaceMainVerifier(root)});
  const first=await save({...doc,source},{},freezeOptions);
  git('commit','--allow-empty','-qm','后继');
  const definition={...doc,source:{...source,revision:git('rev-parse','HEAD')}};
  const id=randomUUID(),validationId=randomUUID(),db=f.db;
  await db.query('ALTER TABLE tasks ADD COLUMN IF NOT EXISTS result jsonb, ADD COLUMN IF NOT EXISTS tenant_id text, ADD COLUMN IF NOT EXISTS claimed_by text');
  await db.query(`INSERT INTO tasks(id,title,status,claimed_by,payload) VALUES($1,'刷新','in_progress','author','{"workflow_authoring":true}')`,[id]);
  const app=express().use(express.json(),createWorkflowAuthoringRouter({db,freezeOptions}));
  const post=(path,body)=>request(app).post(`/runs/${id}/${path}`).send(body);
  const init={operation:'update',goal:'刷新来源',actor:'author',workflow_id:first.workflow_id,expected_version:first.version,
    registration_protocol:'definition-freeze-v1',expected_definition_version_id:first.current_definition_version_id};
  await post('init',init).expect(422);
  await post('init',{...init,expected_source_commit:source.revision}).expect(200);
  const submit=(stage,revision,output)=>post('submit',{stage,revision,output,submission_id:`${id}-${stage}`});
  await submit('intake',0,{goal:init.goal,capability_id:doc.capability_id,inputs:['合同'],outputs:['冻结'],acceptance:['读回']}).expect(200);
  await submit('reuse',1,{search_terms:[doc.key],candidates:[{kind:'workflow',id:first.workflow_id,decision:'reuse',reason:'同版'}]}).expect(200);
  await submit('compose',2,{definition}).expect(200);
  await submit('build',3,{reuse_only:true,implementation_task_ids:[],evidence_refs:['src/report.js']}).expect(200);
  await submit('verify',4,{validation_task_id:validationId}).expect(422);
  await db.query(`INSERT INTO tasks(id,title,status,result) VALUES($1,'验收','completed',$2)`,[validationId,{workflow_validation:{
    verdict:'PASS',actor:'verifier',definition_sha256:registrationDigest(definition),activity_keys:['read'],evidence_refs:['报告读回']}}]);
  await submit('verify',4,{validation_task_id:validationId}).expect(200);
  const done=await submit('register',5,{});
  expect(done.status,JSON.stringify(done.body)).toBe(200);
  expect(done.body.receipt.output).toMatchObject({readback_verified:true,replayed:false,version:first.version});
  expect((await db.query(`SELECT v.source_commit FROM workflows w JOIN workflow_definition_versions v
    ON w.current_definition_version_id=v.id WHERE w.id=$1`,[first.workflow_id])).rows[0].source_commit).toBe(definition.source.revision);
});

it('未冻结的旧协议只声明 Workspace 仓名，仍可按原成功回执重放同一定义',async()=>{
  const definition=await internalDefinition();
  const legacy={registrationProtocol:undefined,operation:'create'};
  const first=await save(definition,legacy);
  await f.db.query('ALTER TABLE tasks ADD COLUMN IF NOT EXISTS result jsonb');
  await f.db.query(`INSERT INTO tasks(title,status,payload,result) VALUES('原回执','completed','{"workflow_authoring":true}',$1)`,
    [{workflow_authoring:{outputs:{register:first}}}]);
  await expect(save(definition,legacy)).resolves.toMatchObject({replayed:true,workflow_id:first.workflow_id});
});
