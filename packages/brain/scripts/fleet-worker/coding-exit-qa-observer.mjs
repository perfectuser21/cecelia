import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { request } from 'node:http';
import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hex=/^[a-f0-9]{64}$/;
const sha=/^[a-f0-9]{40}$/;
const fields=['task_id','run_id','repo','branch','machine_id','account_id'];
const kinds=['positive','running','bad_signature','wrong_run'];
const fixtureClaimMs=Date.parse('2026-01-01T00:00:00.000Z');
const fail=reason=>{throw Error('coding_exit_qa_observer_'+reason);};
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

function validateCases(cases) {
  if (!Array.isArray(cases) || cases.length!==4 || new Set(cases.map(x=>x?.scenario)).size!==4
    || !kinds.every(kind=>cases.some(x=>x?.scenario===kind))
    || new Set(cases.map(x=>x?.run_id)).size!==4 || new Set(cases.map(x=>x?.task_id)).size!==4) fail('cases_invalid');
  for (const row of cases) {
    if (!row || Object.keys(row).sort().join(',')!==[...fields,'scenario'].sort().join(',')
      || !uuid.test(row.task_id ?? '') || !uuid.test(row.run_id ?? '')
      || row.repo!=='perfectuser21/zenithjoy-toonflow' || !/^cp-[a-zA-Z0-9_-]{1,120}$/.test(row.branch ?? '')
      || row.machine_id!=='us-mac-m4' || row.account_id!=='team6') fail('cases_invalid');
  }
}
function authenticated(token, envelope, row, input, kind) {
  if (!input || Object.keys(input).sort().join(',')!==[...fields,'request_nonce'].sort().join(',')
    || !fields.every(key=>input[key]===row[key]) || !uuid.test(input.request_nonce ?? '')
    || !envelope || Object.keys(envelope).sort().join(',')!=='receipt,signature') fail('worker_identity');
  const receipt=envelope.receipt, running=kind==='running';
  const expectedKeys=['schema_version',...fields,'request_nonce','status',...(running?[]:['exit_code','signal'])];
  if (!receipt || Object.keys(receipt).sort().join(',')!==expectedKeys.sort().join(',')
    || receipt.schema_version!=='fleet-coding-inspect/v1' || receipt.request_nonce!==input.request_nonce
    || !fields.filter(key=>key!=='run_id').every(key=>receipt[key]===row[key])
    || (kind==='wrong_run' ? (!uuid.test(receipt.run_id ?? '') || receipt.run_id===row.run_id) : receipt.run_id!==row.run_id)
    || receipt.status!==(running?'running':'exited')
    || (!running && (receipt.exit_code!==1 || receipt.signal!==null))) fail('worker_identity');
  const expected=createHmac('sha256',token).update(JSON.stringify(receipt)).digest();
  const provided=typeof envelope.signature==='string' && hex.test(envelope.signature)
    ? Buffer.from(envelope.signature,'hex') : Buffer.alloc(0);
  const correct=provided.length===expected.length && timingSafeEqual(provided,expected);
  if (correct === (kind==='bad_signature')) fail('worker_signature');
  return digest(envelope);
}

export async function observeCodingExitQa({ client,cases,token,audit,revision }) {
  validateCases(cases);
  if (!client || typeof client.query!=='function' || !hex.test(token ?? '') || !sha.test(revision ?? '')
    || !audit || Object.keys(audit).sort().join(',')!=='cases,preflight,start_count'
    || audit.start_count!==0) fail('input_invalid');
  const preflight=cases.find(row=>row.scenario==='positive');
  const workerHash=authenticated(token,audit.preflight?.envelope,preflight,audit.preflight?.request,'positive');
  const nonces=new Set([audit.preflight.request.request_nonce]);
  const auditKeys=Object.keys(audit.cases ?? {});
  if (auditKeys.length!==4 || !cases.every(row=>Object.hasOwn(audit.cases,row.run_id))) fail('audit_invalid');
  let rows, sentinel;
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    rows=(await client.query(`
      SELECT t.id AS task_id,r.run_id,t.status AS task_status,r.status AS run_status,r.ended_at,
        (t.result #>> '{managed_coding_exit,exit_code}')::integer AS exit_code,
        (SELECT count(*)::integer FROM task_events e WHERE e.task_id=t.id AND e.event_type='managed_coding_exit_reconciled') AS event_count,
        (SELECT COALESCE(jsonb_agg(e.payload),'[]'::jsonb) FROM task_events e WHERE e.task_id=t.id AND e.event_type='managed_coding_exit_reconciled') AS events,
        t.payload->>'branch' AS branch,t.payload->>'base_repo' AS repo,t.payload->>'current_run_id' AS current_run_id,
        t.claimed_by,t.claimed_at::text AS claimed_at,t.result->'managed_coding_exit' AS task_record,
        r.result->'managed_coding_exit' AS run_record,(r.result->>'exit_code')::integer AS run_exit_code,
        r.context->'coding_launch' AS launch
      FROM tasks t JOIN task_runs r ON r.task_id=t.id
      WHERE t.id = ANY($1::uuid[]) AND r.run_id = ANY($2::text[])`,
    [cases.map(row=>row.task_id),cases.map(row=>row.run_id)])).rows;
    const checks=await client.query("SELECT value_json FROM working_memory WHERE key=$1",['scheduler_job_last_run:toonflow-coding-exit-reaper']);
    if (checks.rows.length>1 || (checks.rows.length===1 && checks.rows[0].value_json?.ok!==true)) fail('scheduler_unconfirmed');
    sentinel=checks.rows.length===1;
    await client.query('COMMIT');
  } catch(error) { await client.query('ROLLBACK'); throw error; }
  if (!Array.isArray(rows) || rows.length!==4) fail('database_binding');
  const results={};
  for (const row of cases) {
    const matching=rows.filter(value=>value.task_id===row.task_id && value.run_id===row.run_id);
    if (matching.length!==1) fail('database_binding');
    const value=matching[0], launch=value.launch, entry=audit.cases[row.run_id];
    if (value.branch!==row.branch || value.repo!==row.repo || value.current_run_id!==row.run_id
      || !launch || launch.schema_version!=='fleet-coding-start/v1'
      || !['accepted','already_accepted'].includes(launch.status) || !fields.every(key=>launch[key]===row[key])
      || !entry || !Number.isSafeInteger(entry.inspect_count) || entry.inspect_count<0
      || !Number.isSafeInteger(entry.launch_count) || entry.launch_count<0) fail('database_binding');
    if (entry.inspect_count===0) {
      if (entry.request!==null || entry.envelope!==null || entry.receipt_sha256!==null) fail('audit_invalid');
    } else {
      if (entry.inspect_count!==1 || authenticated(token,entry.envelope,row,entry.request,row.scenario)!==entry.receipt_sha256) fail('audit_invalid');
      if (nonces.has(entry.request.request_nonce)) fail('audit_invalid');
      nonces.add(entry.request.request_nonce);
    }
    if (!Number.isSafeInteger(value.event_count) || value.event_count<0 || !Array.isArray(value.events)
      || value.events.length!==value.event_count) fail('database_binding');
    if (value.run_status==='running') {
      if (value.task_status!=='in_progress' || value.ended_at!=null || value.event_count!==0
        || value.claimed_by!=='isolated-qa' || Date.parse(value.claimed_at)!==fixtureClaimMs
        || value.task_record!=null || value.run_record!=null || value.run_exit_code!=null || value.exit_code!=null) fail('database_binding');
    } else if (value.run_status==='failed') {
      const record=value.task_record;
      if (row.scenario!=='positive' || value.task_status!=='failed' || value.ended_at==null
        || value.claimed_by!=null || value.claimed_at!=null || value.event_count!==1
        || value.exit_code!==1 || value.run_exit_code!==1 || !record
        || !fields.every(key=>record[key]===row[key]) || record.claimed_by!=='isolated-qa'
        || Date.parse(record.claimed_at)!==fixtureClaimMs || record.exit_code!==1 || record.signal!==null
        || record.retry_safe!==false || !Number.isFinite(Date.parse(record.observed_at))
        || !isDeepStrictEqual(record,value.run_record) || !isDeepStrictEqual(record,value.events[0])) fail('database_binding');
    } else fail('database_binding');
    results[row.scenario]={task_status:value.task_status,run_status:value.run_status,event_count:value.event_count,
      exit_code:value.exit_code ?? null,inspect_count:entry.inspect_count,launch_count:entry.launch_count};
  }
  return {status:'observed',revision,job_available:sentinel,
    worker:{status:'exited',exit_code:1,receipt_sha256:workerHash},cases:results};
}

export async function seedCodingExitQa(client,cases) {
  validateCases(cases);
  const machine=randomUUID(),version=randomUUID(), endpoint='http://127.0.0.1:9';
  await client.query('BEGIN');
  try {
    const existing=await client.query("SELECT 1 FROM execution_nodes WHERE canonical_id='us-mac-m4' UNION ALL SELECT 1 FROM tasks WHERE id=ANY($1::uuid[]) LIMIT 1",[cases.map(row=>row.task_id)]);
    if (existing.rows.length) fail('fixture_exists');
    await client.query("INSERT INTO system_registry(id,type,name,status,metadata) VALUES($1,'machine','isolated-coding-exit','active','{}')",[machine]);
    await client.query("INSERT INTO execution_nodes(machine_registry_id,canonical_id) VALUES($1,'us-mac-m4')",[machine]);
    await client.query(`INSERT INTO execution_node_versions(id,machine_registry_id,revision,identity_mode,worker_id,platform,endpoints,profile,config_hash,state)
      VALUES($1,$2,1,'legacy-v1','us-mac-m4','darwin',$3,'{}',$4,'active')`,[version,machine,{worker:endpoint},'0'.repeat(64)]);
    await client.query('UPDATE execution_nodes SET current_version_id=$2 WHERE machine_registry_id=$1',[machine,version]);
    await client.query(`INSERT INTO execution_grants(id,node_version_id,surface,provider,account_id,repo_scope,profile_id,provenance,state)
      VALUES($1,$2,'harness','codex','team6',$3,'managed-coding-toonflow','isolated-qa','active')`,[randomUUID(),version,['perfectuser21/zenithjoy-toonflow']]);
    for (const row of cases) {
      const payload={repo:'zenithjoy-toonflow',base_repo:row.repo,branch:row.branch,current_run_id:row.run_id,map_scope:['toonflow_managed_coding']};
      const launch={schema_version:'fleet-coding-start/v1',status:'accepted',...Object.fromEntries(fields.map(key=>[key,row[key]]))};
      await client.query(`INSERT INTO tasks(id,title,task_type,status,executor_kind,claimed_by,claimed_at,payload,result)
        VALUES($1,$2,'codex_dev','in_progress','external-worker','isolated-qa',TIMESTAMPTZ '2026-01-01 00:00:00+00',$3,'{}')`,
      [row.task_id,'isolated coding exit fixture '+row.task_id,payload]);
      await client.query("INSERT INTO task_runs(id,task_id,run_id,status,context,result) VALUES($1,$2,$3,'running',$4,'{}')",
        [randomUUID(),row.task_id,row.run_id,{coding_launch:launch}]);
    }
    await client.query('COMMIT');
    return {status:'seeded'};
  } catch(error) { await client.query('ROLLBACK'); throw error; }
}

function auditRequest(controlToken) {
  return new Promise((resolve,reject)=>{
    const req=request({socketPath:'/run/qa-control/control.sock',path:'/audit',method:'POST',
      headers:{authorization:'Bearer '+controlToken,'content-type':'application/json'}},res=>{
      const chunks=[];let size=0;
      res.on('data',chunk=>{size+=chunk.length;if(size>65536)res.destroy();else chunks.push(chunk);});
      res.on('error',reject);
      res.on('end',()=>{try{if(res.statusCode!==200)fail('audit_unavailable');resolve(JSON.parse(Buffer.concat(chunks).toString()));}catch(error){reject(error);}});
    });
    req.on('error',reject);req.end('{}');
  });
}
function assertContainer(mode) {
  const user=mode==='observe'?'cecelia_qa_observer':'cecelia_qa';
  if (process.platform!=='linux' || !existsSync('/.dockerenv')
    || Object.values(networkInterfaces()).flat().some(item=>item && !item.internal)
    || process.env.DB_HOST!=='/run/qa-postgres' || process.env.DB_NAME!=='coding_exit_qa'
    || process.env.DB_USER!==user || process.env.DATABASE_URL || process.env.PGPASSWORD) fail('environment_invalid');
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const mode=process.argv[2];
  assertContainer(mode);
  let raw='';for await (const chunk of process.stdin) {raw+=chunk;if(raw.length>16384)fail('input_too_large');}
  const input=JSON.parse(raw);
  const expected=mode==='seed'?['cases','database_password']:mode==='observe'?['cases','token','control_token','revision','database_password']:[];
  if (!expected.length || !input || Object.keys(input).sort().join(',')!==expected.sort().join(',')
    || !hex.test(input.database_password ?? '')) fail('input_invalid');
  const pg=createRequire('/app/package.json')('pg');
  const user=mode==='observe'?'cecelia_qa_observer':'cecelia_qa';
  const client=new pg.Client({host:'/run/qa-postgres',database:'coding_exit_qa',user,password:input.database_password,port:5432});
  await client.connect();
  try {
    const identity=(await client.query("SELECT current_database() AS name,current_user AS role,inet_server_addr() AS address")).rows[0];
    if (identity.name!=='coding_exit_qa' || identity.role!==user || identity.address!==null) fail('database_identity');
    const result=mode==='seed' ? await seedCodingExitQa(client,input.cases)
      : await observeCodingExitQa({client,cases:input.cases,token:input.token,audit:await auditRequest(input.control_token),revision:input.revision});
    console.log(JSON.stringify(result));
  } finally { await client.end(); }
}
