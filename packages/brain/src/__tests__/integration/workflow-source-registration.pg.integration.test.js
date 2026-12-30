import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { beforeAll, afterAll, it, expect } from 'vitest';
import { registerWorkflowSource } from '../../lib/workflow-source-registration.js';
import { syncActivityContracts } from '../../activity-contract-sync.js';
import { versionsDatabase,seedWorkflows } from '../fixtures/definition-versions-db.js';
import { centralFixture } from '../fixtures/central-workflow.js';
import { DB_DEFAULTS } from '../../db-config.js';
const database=DB_DEFAULTS.database;
if(database!=='cecelia_scratch'&&!(database==='cecelia_test'&&process.env.CI==='true'&&process.env.GITHUB_ACTIONS==='true'))throw Error('只允许scratch或正式CI测试库');
const schema=`source_cas_${randomUUID().replaceAll('-','')}`,id=randomUUID(),cap=randomUUID();
const pool=new pg.Pool({...DB_DEFAULTS,max:3});
const scoped={connect:async()=>{const c=await pool.connect();await c.query(`SET search_path TO ${schema}`);return c;}};
const request={workflow_id:id,capability_id:cap,revision:'a'.repeat(40),actor:'Codex-test',source_repo:'perfectuser21/zenithjoy-workspace',source_path:'product-map/contracts/douyin_video_publish.yaml',source_capability:'douyin_video_publish',source_workflow:'douyin-video-publish',expected:{source_repo:null,source_path:null,source_capability:null,source_workflow:null,contract_sync_revision:0}};
const options={readContract:async()=>({sha256:'f'.repeat(64),document:{capability:'android_worker_publish',contract_key:'douyin_video_publish',workflow:'douyin-video-publish',brain_workflow_key:'douyin_video_publish.android',source_repo:request.source_repo,activities:[]}})};
beforeAll(async()=>{
 await pool.query(`CREATE SCHEMA ${schema}`);
 await pool.query(`CREATE TABLE ${schema}.capabilities(id uuid PRIMARY KEY,capability_code text NOT NULL)`);
 await pool.query(`CREATE TABLE ${schema}.workflows(id uuid PRIMARY KEY,key text,capability_id uuid REFERENCES ${schema}.capabilities(id),status text,version text,source_repo text,source_path text,source_workflow text,source_capability text,contract_sync_revision integer DEFAULT 0,updated_at timestamptz)`);
 await pool.query(`INSERT INTO ${schema}.capabilities VALUES($1,'android_worker_publish')`,[cap]);
 await pool.query(`INSERT INTO ${schema}.workflows(id,key,capability_id,status,version) VALUES($1,'douyin_video_publish.android',$2,'paused','1.0')`,[id,cap]);
});
afterAll(async()=>{await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await pool.end();});
it('双连接同旧版本只能成功一次；真实来源回读，不激活、不改版本',async()=>{
 const outcomes=await Promise.allSettled([registerWorkflowSource(scoped,request,options),registerWorkflowSource(scoped,request,options)]);
 expect(outcomes.filter(r=>r.status==='fulfilled')).toHaveLength(1);
 expect(outcomes.find(r=>r.status==='rejected').reason.code).toBe('WORKFLOW_SOURCE_CAS_CONFLICT');
 const row=(await pool.query(`SELECT * FROM ${schema}.workflows WHERE id=$1`,[id])).rows[0];
 expect(row).toMatchObject({source_repo:request.source_repo,source_path:request.source_path,source_workflow:request.source_workflow,source_capability:request.source_capability,contract_sync_revision:1,status:'paused',version:'1.0'});
});
it('中央与 Workspace 共享活动身份，禁止跨仓重复归属；同一流程能按 CAS 切换并回退',async()=>{
 const {registration,document,readArtifact,key}=centralFixture(request.revision);
 const {id:target,capability_id:owner,source_repo,source_workflow,source_capability,source_path}=registration;
 const legacy={source_repo:request.source_repo,source_capability:key,source_path:`product-map/contracts/${key}.yaml`,source_workflow};
 const next={source_repo,source_path,source_capability,source_workflow};
 await pool.query(`INSERT INTO ${schema}.capabilities VALUES($1,$2)`,[owner,document.capability]);
 await pool.query(`INSERT INTO ${schema}.workflows(id,key,capability_id,status,version) VALUES($1,$2,$3,'paused','2.0')`,[target,key,owner]);
 const base={...request,workflow_id:target,capability_id:owner};
 const readContract=async()=>({sha256:'a'.repeat(64),document:{...document,source_repo:legacy.source_repo}});
 await registerWorkflowSource(scoped,{...base,...legacy},{readContract});
 const migrate={...base,...next,expected:{...legacy,contract_sync_revision:1}};
 await registerWorkflowSource(scoped,migrate,{readArtifact});
 await expect(registerWorkflowSource(scoped,migrate,{readArtifact})).rejects.toMatchObject({code:'WORKFLOW_SOURCE_CAS_CONFLICT'});
 const read=async()=>(await pool.query(`SELECT * FROM ${schema}.workflows WHERE id=$1`,[target])).rows[0];
 expect(await read()).toMatchObject({...next,contract_sync_revision:2,status:'paused',version:'2.0'});
 const other=randomUUID();
 await pool.query(`INSERT INTO ${schema}.workflows(id,key,capability_id,status) VALUES($1,'other',$2,'paused')`,[other,owner]);
 await expect(registerWorkflowSource(scoped,{...base,...legacy,workflow_id:other},
  {readContract:async()=>({sha256:'d'.repeat(64),document:{...document,brain_workflow_key:'other',source_repo:legacy.source_repo}})}))
  .rejects.toMatchObject({code:'WORKFLOW_SOURCE_ALREADY_OWNED'});
 await registerWorkflowSource(scoped,{...base,...legacy,expected:{...next,contract_sync_revision:2}},{readContract});
 expect(await read()).toMatchObject({...legacy,contract_sync_revision:3,status:'paused',version:'2.0'});
});

it('中央来源无登记时拒绝，全退役则不下载包，停用引用且保留其他流程仍在使用的活动',async()=>{
 const f=await versionsDatabase();
 try{
  const {db}=f, {keyword,benchmark}=await seedWorkflows(db);
  await f.migrate();
  const {registration:w,revision}=centralFixture();
  const options={repo:w.source_repo,expectedRevision:revision,synchronizeSteps:true,readArtifact:()=>{throw Error('不应取包');}};
  await expect(syncActivityContracts(db,options)).rejects.toThrow('中央仓未登记');
  await db.query(`UPDATE workflows SET status='retired',key=$2,source_repo=$3,source_path=$4,
    source_capability=$2,source_workflow=$5 WHERE id=$1`,[keyword,w.key,w.source_repo,w.source_path,w.source_workflow]);
  const own=randomUUID(),shared=randomUUID();
  await db.query(`INSERT INTO activities(id,name,capability_key,activity_key,status) VALUES
    ($1,'自用',$3,'own','planned'),($2,'共用',$3,'shared','planned')`,[own,shared,w.key]);
  await db.query(`INSERT INTO workflow_activity_refs(workflow_id,slot_key,activity_id,sequence_no,active)
    VALUES($1,'own',$3,1,true),($1,'shared',$4,2,true),($2,'shared',$4,1,true)`,[keyword,benchmark,own,shared]);
  const active=async()=> (await db.query('SELECT workflow_id FROM workflow_activity_refs WHERE active')).rows;
  await expect(syncActivityContracts(db,{...options,beforeCommit:()=>{throw Error('提交中断');}})).rejects.toThrow('提交中断');
  expect(await active()).toHaveLength(3);
  expect((await syncActivityContracts(db,options)).deprecated).toEqual([w.key+'.own']);
  expect(await active()).toEqual([{workflow_id:benchmark}]);
  expect((await db.query('SELECT status FROM activities WHERE id=$1',[shared])).rows[0].status).toBe('planned');
  expect((await syncActivityContracts(db,options)).deprecated).toEqual([]);
 }finally{await f.close();}
});
