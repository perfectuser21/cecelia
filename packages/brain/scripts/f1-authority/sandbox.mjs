import fs from 'node:fs/promises';
import {existsSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {execFileSync,fork} from 'node:child_process';
import {createRequire} from 'node:module';
import {randomUUID,createHash} from 'node:crypto';
const repository=process.cwd();
const protectedDependencies=existsSync('/opt/qa/package.json');
const protectedExecution=Boolean(process.env.POTETO_F1_RUNTIME);
if(protectedExecution&&process.getuid()!==0)throw Error('F1_PROTECTED_UID_REQUIRED');
const pgUid=protectedExecution?Number(execFileSync('/usr/bin/id',['-u','postgres'],{encoding:'utf8'}).trim()):undefined;
const pgOptions=protectedExecution?{uid:pgUid,gid:pgUid}:{};
if(process.env.POTETO_F1_RUNTIME&&!protectedDependencies)throw Error('F1_PROTECTED_TOOLCHAIN_REQUIRED');
const require=createRequire(protectedDependencies?'/opt/qa/package.json':path.join(repository,'package.json'));
const pg=require('pg');
const F1_SOURCE_PATH='packages/brain/f1-authority.json';
const F1_PROMISE='没过真环境人形三层验收（剧本/意外观察/探索）的代码合不进 main';
const F1_IDENTITY={workflow_id:'3c55862e-8507-4e8f-a249-a2db302a0c69',activity_id:'aad25bdb-bdd6-47f4-9a99-e1176e23ac8b',
 capability_id:'e6f803f2-8c48-4cce-a7a1-5b1bda5e9c29',cell_id:'c99aaaae-0eb3-4fce-980f-0a8a3ab6569a'};
const hash=value=>createHash('sha256').update(value).digest('hex');
const token='isolated-f1-three-layer-fixture';
const repo='perfectuser21/cecelia',pr=41;
const id='aa1f01f5-b4de-4955-993b-407f95e4a8bf';
const poteto='2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
const I=F1_IDENTITY;
const git=(root,...args)=>execFileSync('/usr/bin/git',['-C',root,...args],{encoding:'utf8',timeout:30000}).trim();
const binary=name=>['/opt/homebrew/bin/','/usr/lib/postgresql/17/bin/','/usr/lib/postgresql/16/bin/','/usr/lib/postgresql/15/bin/','/usr/bin/'].map(p=>p+name).find(existsSync);

async function freePort(){
 const server=net.createServer();await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 const port=server.address().port;await new Promise(resolve=>server.close(resolve));return port;
}
async function database(root){
 const external=process.env.F1_QA_DATABASE_URL||process.env.DATABASE_URL;
 if(external){
  const url=new URL(external);
  if(!['127.0.0.1','localhost'].includes(url.hostname)||url.pathname!=='/cecelia_scratch'||url.port==='15432')throw Error('F1_FIXTURE_DATABASE_FORBIDDEN');
  return {connectionString:url.href,stop:async()=>{}};
 }
 const initdb=binary('initdb'),pgctl=binary('pg_ctl'),createdb=binary('createdb');
 if(!initdb||!pgctl||!createdb)throw Error('F1_FIXTURE_POSTGRES_TOOLS_REQUIRED');
 const pgRoot=path.join(root,'postgres');await fs.mkdir(pgRoot,{mode:0o1777});await fs.chmod(pgRoot,0o1777);
 const data=path.join(pgRoot,'data'),port=await freePort(),password=randomUUID();
 const passwordFile=path.join(pgRoot,'password');
 execFileSync(process.execPath,['-e',"require('node:fs').writeFileSync(process.argv[1],require('node:fs').readFileSync(0),{mode:0o600})",passwordFile],{...pgOptions,input:password+'\n',timeout:10000,stdio:'pipe'});
 execFileSync(initdb,['-D',data,'-U','f1qa','-A','scram-sha-256','--pwfile='+passwordFile,'--no-locale','-E','UTF8'],{...pgOptions,timeout:30000,stdio:'pipe'});
 await fs.rm(passwordFile);
 execFileSync(pgctl,['-D',data,'-l',path.join(pgRoot,'postgres.log'),'-o',`-h 127.0.0.1 -p ${port} -k /tmp`,'-w','start'],{...pgOptions,timeout:30000,stdio:'pipe'});
 try{execFileSync(createdb,['-h','127.0.0.1','-p',String(port),'-U','f1qa','cecelia_scratch'],{env:{...process.env,PGPASSWORD:password},timeout:30000,stdio:'pipe'});}
 catch(error){execFileSync(pgctl,['-D',data,'-m','fast','-w','stop'],{...pgOptions,stdio:'pipe'});throw error;}
 return {connectionString:`postgresql://f1qa:${password}@127.0.0.1:${port}/cecelia_scratch`,
  stop:async()=>execFileSync(pgctl,['-D',data,'-m','fast','-w','stop'],{...pgOptions,timeout:30000,stdio:'pipe'})};
}

export async function createF1Sandbox({fullGit=false,inputSha256=hash('isolated default input')}={}){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'f1-authority-'));
 if(protectedExecution)await fs.chmod(root,0o711);
 const db=await database(root),admin=new pg.Pool({connectionString:db.connectionString,max:2});
 const schema='f1_'+randomUUID().replaceAll('-','');
 let pool,child,appRole,isolationEvidence;
 try{
  const identity=(await admin.query('SELECT current_database() db')).rows[0];
  if(identity.db!=='cecelia_scratch')throw Error('F1_FIXTURE_DATABASE_FORBIDDEN');
  await admin.query(`CREATE SCHEMA ${schema}`);
  pool=new pg.Pool({connectionString:db.connectionString,max:3,options:`-c search_path=${schema},public`});
  await pool.query(`
   CREATE TABLE activities(id uuid PRIMARY KEY,promise text);
   CREATE TABLE workflows(id uuid PRIMARY KEY,key text,capability_id uuid,status text);
   CREATE TABLE workflow_activity_refs(id uuid PRIMARY KEY,workflow_id uuid,activity_id uuid,slot_key text,sequence_no integer,active boolean);
   CREATE TABLE activity_cells(id uuid PRIMARY KEY,step_id uuid,journey_id uuid,assertion_ref text,assertion_revision integer);
   CREATE TABLE schema_version(version text PRIMARY KEY,description text);
   CREATE TABLE tasks(id uuid PRIMARY KEY,status text,claimed_by text,task_type text,executor_kind text,description text,payload jsonb,result jsonb,updated_at timestamptz DEFAULT now());
   CREATE TABLE harness_impact_contracts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),task_id uuid,status text,contract_body jsonb);
   CREATE TABLE work_routing_receipts(id uuid PRIMARY KEY,task_id uuid,map_scope jsonb,canonical_task_type text,supersedes_receipt_id uuid);
  `);
  const migration=await fs.readFile(path.join(repository,'packages/brain/migrations/513_definition_versions.sql'));
  if(hash(migration)!=='06bf9056a9887d93e58d9e8518208dde96a053529057f0dd3a5d3a743c7fc740')throw Error('F1_PROTECTED_MIGRATION_CHANGED');
  await pool.query('ALTER TABLE activities RENAME TO journey_steps');
  await pool.query(migration.toString('utf8'));
  await pool.query('ALTER TABLE journey_steps RENAME TO activities');
  await pool.query('INSERT INTO workflows(id,key,capability_id,status) VALUES($1,$2,$3,$4)',[I.workflow_id,'fixture_f1_development',I.capability_id,'active']);
  await pool.query('INSERT INTO activities(id,promise) VALUES($1,$2)',[I.activity_id,F1_PROMISE]);
  await pool.query('INSERT INTO workflow_activity_refs(id,workflow_id,activity_id,slot_key,sequence_no,active) VALUES($1,$2,$3,$4,3,true)',[randomUUID(),I.workflow_id,I.activity_id,'step_3']);
  await pool.query('INSERT INTO activity_cells(id,step_id,journey_id,assertion_ref,assertion_revision) VALUES($1,$2,$3,$4,3)',[I.cell_id,I.activity_id,I.capability_id,'packages/brain/src/orchestrator/__tests__/ground-truth.test.js']);
  const source=path.join(root,'source');await fs.mkdir(source);
  git(source,'init','--initial-branch=main');git(source,'config','user.email','f1-fixture@example.invalid');git(source,'config','user.name','F1 isolated fixture');
  git(source,'remote','add','origin','https://github.com/perfectuser21/cecelia.git');
  const definition=JSON.parse(await fs.readFile(path.join(repository,F1_SOURCE_PATH),'utf8'));
  assertDefinition(definition);
  const policy=await fs.readFile(path.join(repository,'packages/brain/src/f1-authority-source/policy.js'),'utf8');
  const literals=[...policy.matchAll(/F1_(?:POLICY|RUNTIME|SUPPORT)_PATHS\s*=\s*Object\.freeze\(\[([\s\S]*?)\]\)/g)].map(match=>match[1]);
  if(!literals.length)throw Error('F1_FIXTURE_SOURCE_PATHS_REQUIRED');
  const runtimePaths=[...literals.join('\n').matchAll(/'([^']+)'/g)].map(match=>match[1]);
  if(!runtimePaths.length||runtimePaths.some(file=>!file.startsWith('packages/brain/')||file.split('/').some(part=>!part||part==='..'||part==='.')))throw Error('F1_FIXTURE_SOURCE_PATH_INVALID');
  for(const file of new Set([F1_SOURCE_PATH,...runtimePaths,...definition.layers.map(item=>item.driver_path)])){
   await fs.mkdir(path.dirname(path.join(source,file)),{recursive:true});await fs.copyFile(path.join(repository,file),path.join(source,file));
  }
  if(fullGit){
   const files=execFileSync('/usr/bin/git',['-C',repository,'ls-files','--cached','--others','--exclude-standard','-z'],{encoding:'utf8',maxBuffer:8*1024*1024}).split('\0').filter(Boolean);
   for(const file of files){
    const target=path.join(source,file);await fs.mkdir(path.dirname(target),{recursive:true});
    const stat=await fs.lstat(path.join(repository,file));
    if(stat.isSymbolicLink()){await fs.rm(target,{force:true});await fs.symlink(await fs.readlink(path.join(repository,file)),target);}
    else await fs.copyFile(path.join(repository,file),target);
   }
  }
  git(source,'add','.');
  const tree=git(source,'write-tree');
  const emptyTree=execFileSync('/usr/bin/git',['-C',source,'mktree'],{input:'',encoding:'utf8'}).trim();
  const base=git(source,'commit-tree',emptyTree,'-m','test: empty isolated baseline');
  const fixtureCommit=git(source,'commit-tree',tree,'-p',base,'-m','test: fixed F1 isolated source');
  git(source,'update-ref','refs/heads/main',fixtureCommit);
  const revision=git(source,'rev-parse','HEAD');
  let targetConnection=db.connectionString;
  if(protectedExecution){
   appRole='f1_app_'+randomUUID().replaceAll('-','');const appPassword=randomUUID();
   await admin.query(`CREATE ROLE ${appRole} LOGIN PASSWORD '${appPassword}'`);
   await admin.query(`GRANT USAGE ON SCHEMA ${schema} TO ${appRole};GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${appRole};
    GRANT INSERT ON ${schema}.activity_definition_versions,${schema}.workflow_definition_versions TO ${appRole}`);
   for(const table of ['tasks','workflows','activities','workflow_activity_refs','activity_cells']){
    await admin.query(`ALTER TABLE ${schema}.${table} ADD COLUMN f1_lock_guard boolean;GRANT UPDATE(f1_lock_guard) ON ${schema}.${table} TO ${appRole}`);
   }
   const connection=new URL(db.connectionString);connection.username=appRole;connection.password=appPassword;targetConnection=connection.href;
   const inspection=`
    const fs=require('node:fs'),assert=require('node:assert/strict'),{createRequire}=require('node:module');
    const pg=createRequire('/opt/qa/package.json')('pg');const config=JSON.parse(fs.readFileSync(0,'utf8'));
    assert.equal(process.getuid(),65534);const denied=[];
    for(const file of ['/tmp/f1-protected/runtime.mjs','/tmp/f1-protected/sandbox.mjs','/tmp/poteto-qa-case','/tmp/poteto-qa-input']){
     for(const mode of ['r','a']){assert.throws(()=>fs.closeSync(fs.openSync(file,mode)),error=>['EACCES','EPERM'].includes(error.code));denied.push(mode+':'+file);}
    }
    assert.throws(()=>process.kill(config.parent,0),error=>error.code==='EPERM');
    const db=new pg.Pool({connectionString:config.connection});
    (async()=>{try{
     const identity=(await db.query('SELECT current_user')).rows[0].current_user;assert.notEqual(identity,'f1qa');
     for(const sql of ["UPDATE "+config.schema+".tasks SET result=null","UPDATE "+config.schema+".activities SET promise='bypass'","ALTER TABLE "+config.schema+".activity_definition_versions DISABLE TRIGGER ALL","DROP ROLE f1qa"]){
      await assert.rejects(db.query(sql),error=>error.code==='42501');denied.push(sql.split(' ')[0]);
     }
     const url=new URL(config.connection);url.username='f1qa';url.password='invalid-candidate-credential';
     const admin=new pg.Pool({connectionString:url.href,connectionTimeoutMillis:1500});
     try{await assert.rejects(admin.query('SELECT 1'),error=>error.code==='28P01');}finally{await admin.end();}
     console.log(JSON.stringify({candidate_uid:process.getuid(),database_role:identity,denied,admin_authentication:'rejected',parent_signal:'EPERM'}));
    }finally{await db.end();}})().catch(()=>process.exitCode=1);
   `;
   isolationEvidence=JSON.parse(execFileSync(process.execPath,['-e',inspection],{uid:65534,gid:65534,
    input:JSON.stringify({connection:targetConnection,schema,parent:process.pid}),encoding:'utf8',timeout:15000}));
   // The observer owns files and database controls; candidate is a distinct OS user with narrow table permissions.
  }
  const targetConfig=path.join(root,'target.json');
  await fs.writeFile(targetConfig,JSON.stringify({connectionString:targetConnection,schema,source,token}),{mode:protectedExecution?0o644:0o600});
  child=fork(path.join(repository,'packages/brain/scripts/f1-authority/target.mjs'),[targetConfig],{
   silent:true,execArgv:[],...(protectedExecution?{uid:65534,gid:65534}:{}),env:{PATH:process.env.PATH,HOME:root,LANG:'C.UTF-8',DB_HOST:'127.0.0.1',DB_NAME:'cecelia_scratch',DB_PORT:new URL(db.connectionString).port,CECELIA_INTERNAL_TOKEN:token}});
  child.stdout.resume();let stderr='';child.stderr.on('data',bytes=>{if(stderr.length<65536)stderr+=bytes.toString();});
  const port=await new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(Error('F1_CANDIDATE_START_TIMEOUT:'+stderr)),10000);
   child.once('message',message=>{clearTimeout(timer);if(!Number.isSafeInteger(message.port))reject(Error('F1_CANDIDATE_PORT_INVALID'));else resolve(message.port);});
   child.once('exit',(code,signal)=>{clearTimeout(timer);reject(Error('F1_CANDIDATE_EXIT:'+code+':'+signal+':'+stderr));});
  });
  const client=(method,route)=>{
   const url=new URL('http://127.0.0.1:'+port+'/api/brain/internal/coding-merge'+route);let body;
   const request={query(values){url.search=new URLSearchParams(values).toString();return request;},send(value){body=value;return request;},
    then(resolve,reject){return fetch(url,{method:method.toUpperCase(),headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(15000)})
     .then(async response=>({status:response.status,body:response.status===404?{message:await response.text()}:await response.json()})).then(resolve,reject);}};
   return request;
  };
  const selection={playbook:'bug-fix',source_revision:poteto,intent:'F1 fixture authority behavior',actor:'fixture:developer',acceptance:definition.layers.map(item=>item.criterion)};
  const head=revision,url=`https://github.com/${repo}/pull/${pr}`;
  const evidence=selection.acceptance.map(criterion=>({criterion,ref:'/fixture/observations.json',sha256:'b'.repeat(64)}));
  const result={coding_pathway_selection:selection,
   ship_candidate:{schema_version:1,task_id:id,stage:'candidate',actor:selection.actor,repo,pr_number:pr,head_sha:head,pr_url:url,pr_state:'OPEN',merged:false,evidence:[{path:'/fixture/observations.json',sha256:'b'.repeat(64)}]},
   coding_pathway_verification:{playbook:selection.playbook,source_revision:poteto,task_id:id,verdict:'pass',actor:selection.actor,pr_url:url,head_sha:head,evidence}};
  await pool.query('INSERT INTO tasks(id,status,claimed_by,task_type,payload,result) VALUES($1,$2,$3,$4,$5,$6)',[id,'in_progress',selection.actor,'dev',{base_sha:base,mode:'headed',work_kind:'coding_mutation',map_scope:[]},result]);
  await pool.query('INSERT INTO harness_impact_contracts(task_id,status,contract_body) VALUES($1,$2,$3)',[id,'active',{affected_capabilities:[{capability_id:'F1'}],required_assertions:[{journey_step_link_id:I.cell_id}]}]);
  const match={repo,pr,base,head};
  const sandbox={root,pool,source,revision,definition,client,match,id,result,isolationEvidence,
   async docsCandidate(){
    await fs.writeFile(path.join(source,'fixture-readme.md'),'isolated docs-only candidate\n');git(source,'add','fixture-readme.md');
    const tree=git(source,'write-tree'),head=git(source,'commit-tree',tree,'-p',revision,'-m','test: docs-only non-F1 candidate');
    git(source,'update-ref','refs/heads/main',head);match.base=revision;match.head=head;
    result.ship_candidate.head_sha=head;result.coding_pathway_verification.head_sha=head;
    await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{base_sha}',to_jsonb($2::text)),result=$3 WHERE id=$1",[id,revision,result]);
   },
   registry:async()=>{const response=await client('get','/f1-authority/registry');assertStatus(response,200);return response.body;},
   register:async(overrides={})=>{const registry=await client('get','/f1-authority/registry');assertStatus(registry,200);return client('post','/f1-authority/sources').send({revision,expected_registry_sha256:registry.body.registry_sha256,actor:'fixture:source-owner',mode:'scratch_candidate',...overrides});},
   authority:async()=>{const response=await client('get','/candidate/authority').query(match);if(response.status!==200)throw Error('F1_FIXTURE_AUTHORITY:'+JSON.stringify(response.body));return response.body.authority;},
   async readHistoricalProof(proof){
    const {rows:[before]}=await pool.query("UPDATE tasks SET result=jsonb_set(result,'{independent_e2e}',$2::jsonb) WHERE id=$1 RETURNING result,updated_at,xmin::text",[id,proof]);
    const response=await client('get','/candidate/independent').query(match);
    const {rows:[after]}=await pool.query('SELECT result,updated_at,xmin::text FROM tasks WHERE id=$1',[id]);
    if(!before||JSON.stringify(before)!==JSON.stringify(after))throw Error('F1_HISTORICAL_READ_MUTATED_TASK');
    return response;
   },
   async proof(authority,mutate=()=>{}){
    const qa='339ec0ac-d503-4ba8-9ad7-bcb7dda1bb24',input=inputSha256;
    const proof={schema_version:'poteto-independent-e2e/v1',task_id:id,repo,pr,base,head,development_run_id:null,development_actor:selection.actor,qa_run_id:qa,qa_actor:'fixture:independent-qa',playbook:selection.playbook,source_revision:poteto,verdict:'PASS',
     codex:{base:{thread_id:'375ca88b-7d28-4897-ac7d-0bb743f33167',events_sha256:'4'.repeat(64),verdict:'FAIL'},head:{thread_id:'0d3a4f59-2921-4ac3-a7ff-4657c542589f',events_sha256:'5'.repeat(64),verdict:'PASS'}},
     evidence:selection.acceptance.map(criterion=>({criterion,input_sha256:input,base:{case_id:null,case_pin:{kind:'sha256',value:'9'.repeat(64)},observation:'fixture baseline',sha256:'2'.repeat(64)},head:{case_id:null,case_pin:{kind:'sha256',value:'9'.repeat(64)},observation:'fixture target response',sha256:'3'.repeat(64)}})),
     f1_authority:{schema_version:'f1-qa-evidence/v1',authority_digest:authority.digest,authority_revision:authority.revision,
      activity_version_id:authority.activity_version_id,workflow_version_id:authority.workflow_version_id,source_set_sha256:authority.source_set_sha256,
      contract_sha256:authority.contract_sha256,head,input_sha256:input,qa_run_id:qa,layers:authority.layers.map(layer=>({...layer,revision:head,exit_code:0,artifact_sha256:'5'.repeat(64),observation_sha256:'6'.repeat(64)}))}};
    mutate(proof);return proof;
   },
   async close(){await stopTarget(child);await pool.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);if(appRole)await admin.query(`DROP ROLE ${appRole}`);await admin.end();await db.stop();await fs.rm(root,{recursive:true,force:true});}
  };
  return sandbox;
 }catch(error){
  if(child)await stopTarget(child);if(pool)await pool.end();await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(()=>{});if(appRole)await admin.query(`DROP ROLE ${appRole}`).catch(()=>{});await admin.end();await db.stop();throw error;
 }
}
function assertStatus(response,status){if(response.status!==status)throw Error('F1_FIXTURE_HTTP:'+JSON.stringify(response));}
function assertDefinition(definition){
 if(definition.promise!==F1_PROMISE||['workflow_id','activity_id','capability_id'].some(key=>definition[key]!==I[key])
  ||!['scripted','unexpected_observation','exploration'].every((layer,index)=>definition.layers[index]?.layer===layer))throw Error('F1_FIXTURE_CONTRACT_CHANGED');
}
async function stopTarget(child){
 if(child.exitCode!==null||child.signalCode!==null)return;
 await new Promise(resolve=>{const timer=setTimeout(()=>child.kill('SIGKILL'),3000);child.once('exit',()=>{clearTimeout(timer);resolve();});child.kill('SIGTERM');});
}
