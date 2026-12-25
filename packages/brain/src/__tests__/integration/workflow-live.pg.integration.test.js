import {createHash,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import express from 'express';
import request from 'supertest';
import {afterAll,beforeAll,expect,it,vi} from 'vitest';
import {versionsDatabase} from '../fixtures/definition-versions-db.js';
import {migrationSql,migrationTable} from '../fixtures/minimum-definition-schema.js';
import {prepareDefinitionFreeze, FREEZE_PROTOCOL} from '../../workflow-authoring/freeze.js';
import {registerWorkflow, registrationDigest} from '../../workflow-authoring/registration.js';
import {buildRunReport} from '../../workflow-foundation/run-report.js';
import {createWorkflowLiveRouter} from '../../routes/workflow-live.js';

const path='packages/brain/src/workflow-live/executors.js';
const repo='perfectuser21/cecelia';
const url='/api/brain/workflow-live/runs';
const token=randomUUID();
const auth={'X-Internal-Token':token};
let fixture, app, order;

function schema(types) {
  const properties=Object.fromEntries(Object.entries(types).map(([name,type])=>[name,typeof type==='string'?{type}:type]));
  return {type:'object',required:Object.keys(types),additionalProperties:false,properties};
}

function read(key, reader, options={}) {
  const field=reader+'_id';
  const output={[field]:'string',key:'string',active:'boolean'};
  if (reader==='workflow') output.activity_count='integer';
  return {
    key,reader,name:'核对'+key,action:'read',needs:[],executor_kind:'code',mutation_intent:'none',
    implementation:{kind:'code',path,ref:path,version:'1.0.0',repo,revision:'contract'},
    acceptance:['目录独立读回一致'],sources:{[field]:'$input.'+field},
    input_schema:schema({[field]:'string'}),output_schema:schema(output),...options,
  };
}

async function register(db,plan) {
  const document={
    key:plan.key,name:plan.name,version:'1.0.0',channel:'internal',form:'code',capability_id:randomUUID(),
    runtime:{kind:'workflow-live-v1',entrypoint:'POST '+url,skill_id:randomUUID(),ends:plan.ends},
    input_schema:plan.input_schema,activities:plan.activities,
  };
  return registerDocument(db,'contracts/'+plan.key+'.json',JSON.stringify(document),plan.key);
}

async function registerDocument(db,ref,text,skillName) {
  const document=JSON.parse(text);
  const stream=randomUUID();
  const {capability_id,runtime:{skill_id}}=document;
  await db.query("INSERT INTO value_streams(id,name) VALUES($1,'隔离价值流')",[stream]);
  await db.query("INSERT INTO capabilities(id,name,parent_journey_id) VALUES($1,'核对目录',$2)",[capability_id,stream]);
  await db.query("INSERT INTO skill_registry(id,name,location,status) VALUES($1,$2,$3,'active')",[skill_id,skillName,path]);
  const source={repo,ref,revision:'a'.repeat(40)};
  const definition={...document,source};
  const freezeProof=await prepareDefinitionFreeze(definition,{readFile:async location=>{
    expect(location).toMatchObject({repo,revision:source.revision});
    if (location.path===source.ref) return text;
    expect(location.path).toBe(path);
    return readFileSync(new URL('../../workflow-live/executors.js',import.meta.url),'utf8');
  }});
  await db.query('BEGIN');
  const receipt=await registerWorkflow(db,definition,{
    registrationProtocol:FREEZE_PROTOCOL,freezeProof,definitionSha256:registrationDigest(definition),
  });
  await db.query('COMMIT');
  expect(receipt.readback_verified).toBe(true);
  return receipt;
}

beforeAll(async()=>{
  vi.stubEnv('CECELIA_INTERNAL_TOKEN',token);
  fixture=await versionsDatabase();
  await fixture.migrate();
  const {db}=fixture;
  await db.query(migrationTable('283_skill_registry_and_journey_step_links.sql','skill_registry'));
  await db.query('ALTER TABLE areas ADD COLUMN IF NOT EXISTS parent_area_id uuid; CREATE TABLE ops_schedule_entries(id bigint PRIMARY KEY)');
  await db.query(migrationSql('514_span_occurrences.sql'));
  await db.query(migrationSql('531_runs_table.sql'));
  for (const table of ['activity_versions','activity_version_builds','activity_release_state','activity_release_events','workflow_production_recipes']) {
    await db.query(migrationTable('541_release_line.sql',table));
  }
  const lookup=read('lookup','activity',{critical:true,when:{path:'$input.include_activity',equals:true}});
  const receipt=await register(db,{
    key:'catalog_review',name:'核对工作流和活动',ends:['catalog','confirm'],
    input_schema:schema({workflow_id:'string',activity_id:'string',include_activity:'boolean'}),
    activities:[
      read('catalog','workflow',{critical:true}),
      lookup,
      read('confirm','verification',{
        needs:['lookup'],input_schema:lookup.output_schema,
        sources:{activity_id:'$activity.lookup.activity_id',key:'$activity.lookup.key',active:'$activity.lookup.active'},
        output_schema:schema({activity_id:'string',verified:'boolean'}),
      }),
    ],
  });
  order={
    workflow_id:receipt.workflow_id,workflow_definition_version_id:receipt.current_definition_version_id,
    input:{workflow_id:receipt.workflow_id,activity_id:receipt.activity_ids[0],include_activity:true},
  };
  app=express().use(express.json()).use('/api/brain/workflow-live',createWorkflowLiveRouter(fixture.createPool(8)));
});

afterAll(async()=>{
  vi.unstubAllEnvs();
  await fixture?.close();
});

const post=body=>request(app).post(url).set(auth).send(body);
const get=id=>request(app).get(url+'/'+id).set(auth);

it('正式冻结定义经 HTTP 并发提交只运行一次，两条支路重叠，下游拿到已核实活动',async()=>{
  const body={...order,request_key:randomUUID()};
  const responses=await Promise.all([post(body),post(body)]);
  for (const response of responses) expect(response.status,response.text).toBe(200);
  const runId=responses[0].body.run.run_id;
  expect(responses[1].body.run.run_id).toBe(runId);
  const {run,spans}=(await get(runId).expect(200)).body;
  expect(run.outcome).toBe('pass');
  expect(run.detail.report.verdict,JSON.stringify(run.detail.report)).toBe('PASS');
  const [catalog,lookup,confirm]=run.detail.report.results;
  expect(catalog.output).toMatchObject({key:'catalog_review',active:true,activity_count:3});
  expect(catalog.refs.length).toBeGreaterThanOrEqual(3);
  expect(lookup.output.activity_id).toBe(order.input.activity_id);
  expect(confirm.output).toEqual({activity_id:order.input.activity_id,verified:true});
  expect(confirm.refs).toHaveLength(2);
  expect(Date.parse(confirm.started_at)).toBeGreaterThanOrEqual(Date.parse(lookup.ended_at));
  expect(Math.max(Date.parse(catalog.started_at),Date.parse(lookup.started_at)))
    .toBeLessThan(Math.min(Date.parse(catalog.ended_at),Date.parse(lookup.ended_at)));
  expect(spans).toHaveLength(3);
  expect(spans.every(s=>s.outcome==='pass' && s.workflow_id===order.workflow_id)).toBe(true);
  await post({...body,input:{...body.input,include_activity:false}}).expect(409);
  expect((await get(runId)).body).toEqual({run,spans});
});

it('条件不符保留工作流交件，活动和下游均不运行',async()=>{
  const body={...order,request_key:randomUUID(),input:{...order.input,include_activity:false}};
  const {run}=(await post(body).expect(200)).body;
  expect(run.detail.report.verdict,JSON.stringify(run.detail.report)).toBe('PASS');
  expect(run.detail.report.results.map(r=>r.status)).toEqual(['PASS','SKIP','SKIP']);
});

it('关键活动缺证阻断下游，保留独立完成分支，重送原单只读回',async()=>{
  const body={...order,request_key:randomUUID(),input:{...order.input,activity_id:randomUUID()}};
  const first=(await post(body).expect(200)).body;
  expect(first.run.outcome).not.toBe('pass');
  expect(first.run.detail.report.verdict).toBe('PARTIAL');
  expect(first.run.detail.report.results.map(r=>r.status)).toEqual(['PASS','UNKNOWN','BLOCKED']);
  expect((await post(body).expect(200)).body).toEqual(first);
});

it('鉴权、租户、定义版本、伪造计划和生产指针缺失均在运行前阻断',async()=>{
  const body={...order,request_key:randomUUID()};
  await request(app).post(url).send(body).expect(401);
  await request(app).get(url+'/missing').expect(401);
  await post(body).set('X-Tenant-Id','other').expect(422);
  await post({...body,activities:[]}).expect(422);
  await post({...body,input:{...body.input,actor:'untrusted'}}).expect(422);
  await post({...body,workflow_definition_version_id:randomUUID()}).expect(409);
  const {rows:[pointer]}=await fixture.db.query(
    'DELETE FROM activity_release_state WHERE activity_id=$1 RETURNING *',[order.input.activity_id]);
  try {
    await post(body).expect(409);
  } finally {
    await fixture.db.query('INSERT INTO activity_release_state(activity_id,production_version_id) VALUES($1,$2)',
      [pointer.activity_id,pointer.production_version_id]);
  }
  expect((await fixture.db.query('SELECT 1 FROM runs WHERE trigger_ref=$1',[body.request_key])).rowCount).toBe(0);
});

async function history(db) {
  await db.query('ALTER TABLE tasks ADD COLUMN tenant_id text, ADD COLUMN IF NOT EXISTS result jsonb');
  await db.query(migrationSql('515_release_definition_evidence.sql'));
  const release=randomUUID(), observation=randomUUID(), hash='b'.repeat(64);
  await db.query(`INSERT INTO release_versions(id,release_key,manifest_sha256,request_sha256,environment,target,actor,payload)
    VALUES($1,'history',$2,$2,'production','fixture/catalog','fixture','{}')`,[release,hash]);
  await db.query(`INSERT INTO release_observations(id,release_id,event_key,attempt_key,payload_sha256,payload,collector,evidence_ref,observed_at)
    VALUES($1,$2,'deployment','attempt',$3,'{}','fixture','fixture',now())`,[observation,release,hash]);
  const {rows:[{contract}]}=await db.query("SELECT payload->'contract' AS contract FROM workflow_definition_versions WHERE id=$1",
    [order.workflow_definition_version_id]);
  const team='8d760098-abb7-43d5-ae95-dad7936e657f';
  const tenants=[team,'other',team,team,'default',null,...Array(11).fill(team)];
  const ids=[];
  for (const [i,tenant] of tenants.entries()) {
    const run_id=randomUUID(), task=randomUUID();
    ids.push(run_id);
    const review={run_id,task_id:task,goal_met:false,suggestion:'补采缺少的依据',
      issues:[{activity_id:'lookup',category:'data',recovered:false,lesson:'读回数据不完整'}]};
    const run_report=buildRunReport({run_id,task_id:task,run:{contract},definition:{
      workflow_id:order.workflow_id,workflow_definition_version_id:order.workflow_definition_version_id,release_id:release,
    }},{status:'failed',review},contract.key);
    await db.query("INSERT INTO tasks(id,title,tenant_id) VALUES($1,'隔离历史',$2)",[task,tenant]);
    await db.query(`WITH history AS (
        INSERT INTO task_runs(task_id,run_id,started_at,ended_at,status,result,context)
        VALUES($1,$2,$3::timestamptz-interval '1 minute',$3,'failed',$4,'{"source":"commander-foundation"}') RETURNING id)
      INSERT INTO run_definition_bindings(run_id,release_id,observation_id,workflow_id,workflow_definition_version_id,
        snapshot_sha256,expected_path,source_kind,task_run_id,attempt_key,actor,payload_sha256,payload)
        SELECT $2,$5,$6,$7,$8,$9,'[]','internal',id,'fixture','commander-foundation',$9,'{}' FROM history`,
      [task,run_id,new Date(Date.UTC(2026,11,i+1)),{run_report},
        release,observation,order.workflow_id,order.workflow_definition_version_id,hash]);
  }
  const [first,foreign,second,missing,fallback,unbound,gap,...recent]=ids;
  return {first,foreign,second,missing,fallback,unbound,gap,recent};
}

async function checkManagementReadback(target,expectedReviews) {
  const ref='packages/brain/contracts/workflow-management-readback.json';
  const bytes=readFileSync(new URL('../../../../../'+ref,import.meta.url));
  expect(createHash('sha256').update(bytes).digest('hex'))
    .toBe('e6bb4e1ad0983d25ae2428c94ad3da54e3521e6c379ce94117cb9dceaa9fe02b');
  const receipt=await registerDocument(fixture.db,ref,bytes.toString('utf8'),'workflow-verification');
  const activity_id=receipt.activity_ids[0];
  for (const [include_activity,include_review] of [[false,false],[true,false],[false,true],[true,true]]) {
    const input={...target,activity_id,include_activity,include_review};
    const body={workflow_id:receipt.workflow_id,workflow_definition_version_id:receipt.current_definition_version_id,
      input,request_key:randomUUID()};
    const {run}=(await post(body).expect(200)).body;
    const {results,verdict}=(await get(run.run_id).expect(200)).body.run.detail.report;
    expect(verdict,JSON.stringify(results)).toBe('PASS');
    const activity=include_activity?'PASS':'SKIP', review=include_review?'PASS':'SKIP';
    expect(results.map(r=>r.status)).toEqual(['PASS',activity,activity,review,review,review]);
    const [catalog,lookup,confirm,...reviews]=results;
    expect(catalog.output).toMatchObject({workflow_id:target.workflow_id,key:'catalog_review',active:true});
    if (include_activity) {
      expect(lookup.output.activity_id).toBe(activity_id);
      expect(confirm.output).toEqual({activity_id,verified:true});
      expect(confirm.refs).toHaveLength(2);
    }
    if (include_review) {
      expect(reviews.map(r=>r.output)).toEqual(expectedReviews);
      for (const r of reviews) expect(r.refs).toHaveLength(2);
      expect(Math.max(...reviews.map(r=>Date.parse(r.started_at))))
        .toBeLessThan(Math.min(...reviews.map(r=>Date.parse(r.ended_at))));
    }
  }
}

it('真实账本复盘仅回放截止点内同租户记录，复核重复问题、比较策略并保留人审',async()=>{
  const ids=await history(fixture.db);
  const fields={workflow_id:'string',through_run_id:'string'};
  const input_schema=schema(fields);
  const list={type:'array',items:{type:'string'}};
  const results={reflect:{recommendations:list},correct:{repeated_issues:list},eval:{baseline_alerts:'integer',candidate_alerts:'integer'}};
  const receipt=await register(fixture.db,{
    key:'workflow_improvement',name:'持续改进',input_schema,ends:Object.keys(results),
    activities:Object.entries(results).map(([reader,extra])=>read(reader,reader,{
      input_schema,sources:{workflow_id:'$input.workflow_id',through_run_id:'$input.through_run_id'},
      output_schema:schema({...fields,sample_size:'integer',human_review_required:'boolean',applied:'boolean',...extra}),
    })),
  });
  const body={workflow_id:receipt.workflow_id,workflow_definition_version_id:receipt.current_definition_version_id,
    request_key:randomUUID(),input:{workflow_id:order.workflow_id,through_run_id:ids.second}};
  const {run,spans}=(await post(body).expect(200)).body;
  expect(run.detail.report.verdict,JSON.stringify(run.detail.report)).toBe('PASS');
  expect(spans).toHaveLength(3);
  const [reflect,correct,evaluation]=run.detail.report.results.map(r=>r.output);
  for (const output of [reflect,correct,evaluation]) {
    expect(output).toMatchObject({...body.input,sample_size:2,human_review_required:true,applied:false});
  }
  expect(reflect.recommendations).toContain('review_data');
  expect(correct.repeated_issues).toEqual(['["lookup","data"]']);
  expect(evaluation).toMatchObject({baseline_alerts:2,candidate_alerts:1});
  async function replayAt(through_run_id) {
    const response=await post({...body,request_key:randomUUID(),input:{...body.input,through_run_id}}).expect(200);
    return response.body.run.detail.report;
  }
  const single=await replayAt(ids.first);
  expect(single.results.map(r=>r.status)).toEqual(['PASS','UNKNOWN','UNKNOWN']);
  expect(single.results[0].output.sample_size).toBe(1);
  for (const anchor of [ids.foreign,ids.fallback,ids.unbound,randomUUID()]) {
    expect((await replayAt(anchor)).summary.UNKNOWN).toBe(3);
  }
  await fixture.db.query("UPDATE task_runs SET result=result #- '{run_report,review}' WHERE run_id=$1",[ids.missing]);
  await fixture.db.query("UPDATE task_runs SET result=jsonb_set(result,'{run_report,review}','null') WHERE run_id=$1",[ids.gap]);
  for (const anchor of [ids.missing,ids.gap,ids.recent.at(-2)]) {
    expect((await replayAt(anchor)).summary.UNKNOWN).toBe(3);
  }
  const recent=await replayAt(ids.recent.at(-1));
  expect(recent.verdict).toBe('PASS');
  expect(recent.results.map(r=>r.output.sample_size)).toEqual([10,10,10]);
  expect(recent.results[2].output).toMatchObject({baseline_alerts:10,candidate_alerts:9});
  await checkManagementReadback({...body.input,through_run_id:ids.recent.at(-1)},recent.results.map(r=>r.output));
  const {rows:[{result}]}=await fixture.db.query('SELECT result FROM task_runs WHERE run_id=$1',[ids.first]);
  for (const field of ['review.task_id','task_id','workflow_definition_version_id','release_id']) {
    const path=['run_report',...field.split('.')];
    await fixture.db.query('UPDATE task_runs SET result=jsonb_set($1::jsonb,$2,to_jsonb($3::text)) WHERE run_id=$4',
      [result,path,randomUUID(),ids.first]);
    const response=await post({...body,request_key:randomUUID()}).expect(200);
    expect(response.body.run.detail.report.verdict,field).toBe('STOP');
    expect(response.body.spans.map(s=>s.outcome),field).toEqual(['fail','fail','fail']);
  }
});

it('同一正式定义的写入、付费与独立读回不符均不放行，其他分支可交付',async()=>{
  const input_schema=schema({workflow_id:'string',activity_id:'string',key:'string',active:'boolean'});
  const receipt=await register(fixture.db,{
    key:'verify_guards',name:'核对执行权限',input_schema,ends:['write','cost','after','read'],
    activities:[
      ...['write','cost'].map(action=>read(action,'workflow',{action})),
      read('check','verification',{
        input_schema:schema({activity_id:'string',key:'string',active:'boolean'}),
        sources:{activity_id:'$input.activity_id',key:'$input.key',active:'$input.active'},
        output_schema:schema({activity_id:'string',verified:'boolean'}),
      }),
      read('after','activity',{needs:['check']}),
      read('read','workflow'),
    ],
  });
  const input={workflow_id:order.workflow_id,activity_id:order.input.activity_id,key:'wrong',active:true};
  const body={workflow_id:receipt.workflow_id,workflow_definition_version_id:receipt.current_definition_version_id,
    request_key:randomUUID(),input};
  const {run,spans}=(await post(body).expect(200)).body;
  expect(run.detail.report.verdict).toBe('PARTIAL');
  expect(run.detail.report.results.map(r=>r.status)).toEqual(['FAIL','FAIL','FAIL','BLOCKED','PASS']);
  for (const result of run.detail.report.results.slice(0,2)) {
    expect(result.refs).toEqual([run.run_id+'/'+result.key+'/denied/'+result.key]);
  }
  expect(spans.filter(s=>s.outcome==='pass').map(s=>s.occurrence_key)).toEqual(['read']);
});
