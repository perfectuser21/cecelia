import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {before,after,test} from 'node:test';
import pg from 'pg';
import {F1_IDENTITY as I,F1_SOURCE_PATH,F1_RUNTIME_PATHS,F1_POLICY_PATHS,F1_SUPPORT_PATHS,F1_LAYERS,F1_PROMISE,F1_TASK_REQUIRED_SQL,F1_TASK_ROUTE_VALID_SQL,taskRequiresF1,readF1Registry,registerF1AuthoritySource,readF1AuthorityForTask} from './source.js';
import {servingF1PolicyMatches} from './git-source.js';
const root=fileURLToPath(new URL('../../../../',import.meta.url));
const url=process.env.F1_SOURCE_DATABASE_URL||process.env.DATABASE_URL;
assert.ok(url,'F1_SOURCE_DATABASE_URL or DATABASE_URL required for real PostgreSQL integration');
const schema=`f1_source_${process.pid}_${Date.now()}`;
const admin=new pg.Pool({connectionString:url,max:1});
const pool=new pg.Pool({connectionString:url,max:3,options:`-c search_path=${schema}`});
let repository,revision,registry;
const observations=[];
const input=()=>({revision,expected_registry_sha256:registry.registry_sha256,actor:'isolated-f1-source',mode:'scratch_candidate'});
const git=(...args)=>execFileSync('/usr/bin/git',['-C',repository,...args],{encoding:'utf8',env:{PATH:'/usr/bin:/bin',HOME:os.tmpdir(),LANG:'C',GIT_AUTHOR_NAME:'F1 fixture',GIT_AUTHOR_EMAIL:'f1@fixture.invalid',GIT_COMMITTER_NAME:'F1 fixture',GIT_COMMITTER_EMAIL:'f1@fixture.invalid'}}).trim();
const options=()=>({scratch_repository:repository});
function commitFixture(message){
  git('add','.');const tree=git('write-tree');let parent;
  try{parent=git('show-ref','--hash','refs/heads/main');}catch{}
  const sha=git('commit-tree',tree,...(parent?['-p',parent]:[]),'-m',message);
  git('update-ref','refs/heads/main',sha);return sha;
}
async function countVersions(){return Number((await pool.query('SELECT count(*) AS count FROM activity_definition_versions')).rows[0].count);}
async function sourceDocument(change=value=>value){
  const value={schema_version:'f1-authority/v1',workflow_id:I.workflow_id,activity_id:I.activity_id,capability_id:I.capability_id,promise:F1_PROMISE,layers:[]};
  for(const layer of F1_LAYERS){const driver_path=`packages/brain/scripts/f1-authority/${layer}.mjs`;const bytes=await fs.readFile(path.join(repository,driver_path));value.layers.push({layer,case_id:`f1.${layer}`,criterion:`F1 ${layer}`,driver_path,content_sha256:createHash('sha256').update(bytes).digest('hex')});}
  await fs.writeFile(path.join(repository,F1_SOURCE_PATH),JSON.stringify(change(value)));
}
before(async()=>{
  const identity=(await admin.query('SELECT current_database() name')).rows[0];assert.equal(identity.name,'cecelia_scratch');
  await admin.query(`CREATE SCHEMA ${schema}`);
  await pool.query(`CREATE TABLE activities(id uuid PRIMARY KEY,promise text);
    CREATE TABLE workflows(id uuid PRIMARY KEY,key text,capability_id uuid,status text);
    CREATE TABLE workflow_activity_refs(id uuid PRIMARY KEY,workflow_id uuid,activity_id uuid,slot_key text,sequence_no int,active boolean);
    CREATE TABLE schema_version(version text PRIMARY KEY,description text,applied_at timestamptz);`);
  await pool.query('ALTER TABLE activities RENAME TO journey_steps');
  await pool.query(await fs.readFile(path.join(root,'packages/brain/migrations/513_definition_versions.sql'),'utf8'));
  await pool.query(`ALTER TABLE journey_steps RENAME TO activities;
    CREATE TABLE activity_cells(id uuid PRIMARY KEY,step_id uuid,journey_id uuid,assertion_ref text,assertion_revision int);
    CREATE TABLE harness_impact_contracts(task_id uuid,status text,contract_body jsonb);
    CREATE TABLE tasks(id uuid PRIMARY KEY,task_type text NOT NULL DEFAULT 'dev',payload jsonb NOT NULL DEFAULT '{}');
    CREATE TABLE initiative_runs(current_task_id uuid);`);
  await pool.query(await fs.readFile(path.join(root,'packages/brain/migrations/413_work_routing_receipts.sql'),'utf8'));
  await pool.query('ALTER TABLE work_routing_receipts DROP CONSTRAINT work_routing_receipts_task_id_key');
  await pool.query(await fs.readFile(path.join(root,'packages/brain/migrations/465_work_routing_receipt_supersession.sql'),'utf8'));
  await pool.query('INSERT INTO workflows(id,key,capability_id,status) VALUES($1,$2,$3,$4)',[I.workflow_id,'f1.workflow',I.capability_id,'active']);
  await pool.query('INSERT INTO activities(id,promise) VALUES($1,$2)',[I.activity_id,F1_PROMISE]);
  await pool.query('INSERT INTO workflow_activity_refs(id,workflow_id,activity_id,slot_key,sequence_no,active) VALUES($1,$2,$3,$4,3,true)',['819f9997-dbfa-4fd0-88ad-996db7aa5f23',I.workflow_id,I.activity_id,'step_3']);
  await pool.query('INSERT INTO activity_cells(id,step_id,journey_id,assertion_ref,assertion_revision) VALUES($1,$2,$3,$4,3)',[I.cell_id,I.activity_id,I.capability_id,'packages/brain/src/orchestrator/__tests__/ground-truth.test.js']);
  registry=await readF1Registry(pool);
  repository=await fs.mkdtemp(path.join(os.tmpdir(),'f1-source-git-'));
  git('init','-b','main');git('remote','add','origin',`https://github.com/${I.repo}.git`);
  for(const p of [...F1_RUNTIME_PATHS,...F1_LAYERS.map(layer=>`packages/brain/scripts/f1-authority/${layer}.mjs`)]){await fs.mkdir(path.dirname(path.join(repository,p)),{recursive:true});await fs.copyFile(path.join(root,p),path.join(repository,p));}
  await sourceDocument();revision=commitFixture('test: fixed F1 source fixture');
});
after(async()=>{if(process.env.F1_SOURCE_EVIDENCE)await fs.writeFile(process.env.F1_SOURCE_EVIDENCE,JSON.stringify({fixture_scope:'real local Git and isolated PostgreSQL, not production main',revision,registry_sha256:registry?.registry_sha256,observations},null,2));await pool.end();await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);await admin.end();if(repository)await fs.rm(repository,{recursive:true,force:true});});
test('canonical impact source selects F1 independently of caller payload flags',async()=>{
  const id='67ec84a2-3877-4145-b82b-18e148211b76';
  await pool.query('INSERT INTO tasks(id) VALUES($1)',[id]);
  assert.equal(await readF1AuthorityForTask(pool,{id,payload:{map_scope:['F1']}}),null);
  await pool.query('INSERT INTO harness_impact_contracts VALUES($1,$2,$3)',[id,'active',{required_assertions:[{journey_step_link_id:I.cell_id}]}]);
  await assert.rejects(readF1AuthorityForTask(pool,{id,payload:{map_scope:[]}}),{code:'F1_AUTHORITY_UNAVAILABLE'});
});
test('router SQL and canonical fallback agree on every supported impact identity shape',async()=>{
  const id='97ec84a2-3877-4145-b82b-18e148211b76';await pool.query('INSERT INTO tasks(id) VALUES($1)',[id]);
  const cases=[{}, {affected_capabilities:[{capability_id:'F1'}]}, {affected_capabilities:[I.capability_id]}, {affected_capabilities:['F1']}, {affected_capabilities:[{capability_id:I.capability_id}]}, {required_assertions:[{journey_step_link_id:I.cell_id}]}, {required_assertions:[{source_bindings:[{journey_step_link_id:I.cell_id}]}]}, {affected_capabilities:[{capability_id:'F2'}]}];
  for(const body of cases){await pool.query('DELETE FROM harness_impact_contracts WHERE task_id=$1',[id]);await pool.query('INSERT INTO harness_impact_contracts VALUES($1,$2,$3)',[id,'active',body]);const selected=(await pool.query(`SELECT ${F1_TASK_REQUIRED_SQL} AS required FROM tasks WHERE id=$1`,[id])).rows[0].required;assert.equal(selected,await taskRequiresF1(pool,{id}));}
});
async function routeTask(taskId,receiptId,{receiptTask=taskId,supersedes=null,scope=['F1'],type='codex_dev'}={}){
  await pool.query('INSERT INTO tasks(id,task_type,payload) VALUES($1,$2,$3) ON CONFLICT(id) DO UPDATE SET task_type=excluded.task_type,payload=excluded.payload',[taskId,type,{routing_receipt_id:receiptId,map_scope:[]}]);
  if(receiptTask!==taskId)await pool.query('INSERT INTO tasks(id,task_type) VALUES($1,$2) ON CONFLICT DO NOTHING',[receiptTask,type]);
  await pool.query(`INSERT INTO work_routing_receipts(id,task_id,source,source_id,work_kind,pipeline,canonical_task_type,map_scope,orchestrator,router_version,route_reason,supersedes_receipt_id,anchor_generation)
    VALUES($1,$2,'f1-source-test',$3,'coding_mutation','agent_development',$4,$5,'codex','fixture','canonical route fixture',$6,$7)`,[receiptId,receiptTask,receiptId,type,JSON.stringify(scope),supersedes,supersedes?2:1]);
}
test('canonical current F1 routing receipt selects a no-impact codex task and ignores payload-only F1',async()=>{
  const taskId='07ec84a2-3877-4145-b82b-18e148211b76',receiptId='17ec84a2-3877-4145-b82b-18e148211b76';
  await routeTask(taskId,receiptId);assert.equal(await taskRequiresF1(pool,{id:taskId,payload:{map_scope:[]}}),true);
  assert.equal((await pool.query(`SELECT ${F1_TASK_REQUIRED_SQL} required FROM tasks WHERE id=$1`,[taskId])).rows[0].required,true);
  const flagOnly='27ec84a2-3877-4145-b82b-18e148211b76';await pool.query('INSERT INTO tasks(id,payload) VALUES($1,$2)',[flagOnly,{map_scope:['F1']}]);assert.equal(await taskRequiresF1(pool,{id:flagOnly,payload:{map_scope:['F1']}}),false);
});
test('wrong-task and superseded routing pointers are refused, not treated as a non-F1 escape',async()=>{
  const taskId='37ec84a2-3877-4145-b82b-18e148211b76',receiptId='47ec84a2-3877-4145-b82b-18e148211b76';
  await routeTask(taskId,receiptId,{receiptTask:'57ec84a2-3877-4145-b82b-18e148211b76'});
  await assert.rejects(taskRequiresF1(pool,{id:taskId}),{code:'F1_AUTHORITY_UNAVAILABLE'});
  const owner='67ec84a2-3877-4145-b82b-18e148211b77',old='77ec84a2-3877-4145-b82b-18e148211b76',next='87ec84a2-3877-4145-b82b-18e148211b76';
  await routeTask(owner,old);await routeTask(owner,next,{supersedes:old});await pool.query("UPDATE tasks SET payload=jsonb_set(payload,'{routing_receipt_id}',$2::jsonb) WHERE id=$1",[owner,JSON.stringify(old)]);
  await assert.rejects(taskRequiresF1(pool,{id:owner}),{code:'F1_AUTHORITY_UNAVAILABLE'});
});
test('real Git source and PostgreSQL immutable versions register and read back all three layers',async()=>{
  const result=await registerF1AuthoritySource(pool,input(),options());
  assert.equal(result.executable,false);assert.equal(result.authority.admission_only,true);
  assert.deepEqual(result.authority.layers.map(item=>item.layer),F1_LAYERS);
  const authority=await readF1AuthorityForTask(pool,{canonical_f1_required:true});
  assert.equal(authority.digest,result.authority.digest);assert.equal(authority.revision,revision);
  assert.deepEqual(authority.support_files.map(item=>item.path),F1_SUPPORT_PATHS);
  assert.equal((await pool.query('SELECT current_definition_version_id FROM activities WHERE id=$1',[I.activity_id])).rows[0].current_definition_version_id,null);
  assert.equal((await pool.query('SELECT current_definition_version_id FROM workflows WHERE id=$1',[I.workflow_id])).rows[0].current_definition_version_id,null);
  assert.equal((await pool.query('SELECT activity_definition_version_id FROM workflow_activity_refs WHERE workflow_id=$1',[I.workflow_id])).rows[0].activity_definition_version_id,null);
  assert.equal((await pool.query('SELECT assertion_revision FROM activity_cells WHERE id=$1',[I.cell_id])).rows[0].assertion_revision,3);
  observations.push({case:'registration_and_independent_readback',registered:result,authority_readback:authority,versions_from_sql:{activity:(await pool.query('SELECT id,source_commit,payload_sha256,contract_sha256 FROM activity_definition_versions')).rows,workflow:(await pool.query('SELECT id,source_commit,payload_sha256,contract_sha256 FROM workflow_definition_versions')).rows}});
});
test('serving-policy byte changes invalidate the stored policy while protected support pins stay immutable',async()=>{
  const registered=await registerF1AuthoritySource(pool,input(),options());
  const bindings=registered.versions.activity.payload.implementation_bindings;
  assert.equal(await servingF1PolicyMatches(bindings,revision),true);
  const stale=bindings.map(item=>item.path===F1_POLICY_PATHS[0]?{...item,content_sha256:'0'.repeat(64)}:item);
  assert.equal(await servingF1PolicyMatches(stale,revision),false);
  const frozen=registered.authority.support_files;
  await fs.appendFile(path.join(repository,F1_SUPPORT_PATHS[0]),'\n// isolated candidate support copy changed\n');
  commitFixture('test: candidate support may differ from protected source');
  assert.deepEqual((await readF1AuthorityForTask(pool,{canonical_f1_required:true})).support_files,frozen);
});
test('same fixed Git source is idempotent and version mutation is rejected by real migration trigger',async()=>{
  const first=await registerF1AuthoritySource(pool,input(),options());const second=await registerF1AuthoritySource(pool,input(),options());
  assert.equal(first.authority.activity_version_id,second.authority.activity_version_id);assert.equal(await countVersions(),1);
  await assert.rejects(pool.query("UPDATE activity_definition_versions SET payload=payload||'{\"tampered\":true}'::jsonb"),/定义快照不可变/);
});
test('registry CAS mismatch rolls back without appending authority versions',async()=>{
  const before=await countVersions();await assert.rejects(registerF1AuthoritySource(pool,{...input(),expected_registry_sha256:'0'.repeat(64)},options()),{code:'F1_REGISTRY_CONFLICT'});assert.equal(await countVersions(),before);
});
test('a registry change after the first append rolls back both version writes and the cell change',async()=>{
  await sourceDocument();const next=commitFixture('test: source revision for late CAS rollback');
  await pool.query(`CREATE FUNCTION fixture_registry_change() RETURNS trigger AS $$ BEGIN UPDATE activity_cells SET assertion_revision=4 WHERE id='${I.cell_id}';RETURN NEW;END $$ LANGUAGE plpgsql;
    CREATE TRIGGER fixture_registry_change AFTER INSERT ON activity_definition_versions FOR EACH ROW EXECUTE FUNCTION fixture_registry_change();`);
  const before=await countVersions();
  try{await assert.rejects(registerF1AuthoritySource(pool,{...input(),revision:next},options()),{code:'F1_REGISTRY_CONFLICT'});assert.equal(await countVersions(),before);assert.equal((await pool.query('SELECT assertion_revision FROM activity_cells WHERE id=$1',[I.cell_id])).rows[0].assertion_revision,3);}
  finally{await pool.query('DROP TRIGGER fixture_registry_change ON activity_definition_versions;DROP FUNCTION fixture_registry_change()');git('update-ref','refs/heads/main',revision);}
});
test('a Git symlink cannot substitute for the fixed regular-file protected driver',async()=>{
  const p=path.join(repository,'packages/brain/scripts/f1-authority/scripted.mjs');
  await fs.unlink(p);await fs.symlink('runtime.mjs',p);await sourceDocument();const badPath=commitFixture('test: invalid source symlink');
  try{await assert.rejects(registerF1AuthoritySource(pool,{...input(),revision:badPath},options()),{code:'F1_SOURCE_PATH_INVALID'});}
  finally{await fs.unlink(p);await fs.copyFile(path.join(root,'packages/brain/scripts/f1-authority/scripted.mjs'),p);git('update-ref','refs/heads/main',revision);}
});
test('a real off-main Git commit and tampered source digest cannot enter immutable history',async()=>{
  const before=await countVersions();
  await sourceDocument(d=>({...d,layers:d.layers.map((item,index)=>index?item:{...item,content_sha256:'0'.repeat(64)})}));
  const broken=commitFixture('test: corrupt pinned driver digest');
  await assert.rejects(registerF1AuthoritySource(pool,{...input(),revision:broken},options()),{code:'F1_SOURCE_CONTENT_MISMATCH'});
  git('update-ref','refs/heads/main',revision);
  await assert.rejects(registerF1AuthoritySource(pool,{...input(),revision:broken},options()),{code:'F1_SOURCE_GIT_UNAVAILABLE'});
  assert.equal(await countVersions(),before);
});
test('production registration rejects serialized witness and callback injection before any production operation',async()=>{
  await assert.rejects(registerF1AuthoritySource(pool,{...input(),mode:'trusted_main',main_run_id:1,witness:{verified:true}},{}),{code:'F1_SOURCE_INPUT_INVALID'});
  await assert.rejects(registerF1AuthoritySource(pool,{...input(),mode:'trusted_main',main_run_id:1},{checkMain:()=>true}),{code:'F1_SOURCE_OPTIONS_INVALID'});
});

test('正式发布只认已结算的运行版本，核实 push main 证明，登记后按当前策略独立读回并复用', async t=>{
  const {releaseDirector}=await import('../lib/director-release.js');
  const {buildF1MainSnapshot}=await import('./main-snapshot.js');
  const prior=process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN='fixture';
  t.after(()=>{if(prior===undefined)delete process.env.GITHUB_TOKEN;else process.env.GITHUB_TOKEN=prior;});
  await pool.query('UPDATE activity_cells SET assertion_revision=4 WHERE id=$1',[I.cell_id]);
  git('update-ref','refs/remotes/origin/main',revision);
  const snapshot=buildF1MainSnapshot(repository,revision);
  const tree=git('rev-parse',revision+'^{tree}');
  const entries=git('ls-tree','-r',revision).split('\n').map(line=>{
    const [meta,path]=line.split('\t'),[mode,type,sha]=meta.split(' ');
    return {path,mode,type,sha};
  });
  const run={id:17,name:'Implementation impact',path:'.github/workflows/implementation-impact.yml',
    head_branch:'main',head_sha:revision,event:'workflow_dispatch',status:'completed',conclusion:'success',repository:{full_name:I.repo}};
  await fs.writeFile(path.join(repository,'head.json'),JSON.stringify(snapshot));
  const zip=execFileSync('zip',['-q','-','head.json'],{cwd:repository});
  let corrupted=false;
  const fetch=t.mock.method(globalThis,'fetch',async (url,init)=>{
    if(url==='https://fixture.blob.core.windows.net/file'){
      assert.equal(init.headers,undefined);return new Response(corrupted ? Buffer.alloc(8) : zip);
    }
    const prefix='https://api.github.com/repos/'+I.repo+'/';
    assert.ok(url.startsWith(prefix));
    assert.equal(init.headers.Authorization,'Bearer fixture');
    const path=url.slice(prefix.length);
    if(path.startsWith('actions/workflows/implementation-impact.yml/runs?'))return Response.json({total_count:1,workflow_runs:[run]});
    if(path==='actions/runs/17')return Response.json(run);
    if(path.startsWith('actions/runs/17/jobs?'))return Response.json({total_count:1,jobs:[{name:'snapshot-main',status:'completed',conclusion:'success'}]});
    if(path.startsWith('actions/runs/17/artifacts?'))return Response.json({total_count:1,artifacts:[{name:'implementation-snapshot-'+revision,id:29,expired:false,workflow_run:{id:17,head_sha:revision}}]});
    if(path==='actions/artifacts/29/zip')return Response.redirect('https://fixture.blob.core.windows.net/file',302);
    if(path==='commits/main')return new Response(revision);
    if(path==='compare/'+revision+'...'+revision)return Response.json({status:'identical',base_commit:{sha:revision},merge_base_commit:{sha:revision}});
    if(path==='git/commits/'+revision)return Response.json({sha:revision,tree:{sha:tree}});
    if(path==='git/trees/'+tree+'?recursive=1')return Response.json({sha:tree,tree:entries,truncated:false});
    if(path.startsWith('git/blobs/')){
      const sha=path.split('/').at(-1);
      const data=execFileSync('/usr/bin/git',['-C',repository,'cat-file','blob',sha]);
      return Response.json({sha,encoding:'base64',content:data.toString('base64'),size:data.length});
    }
    throw Error('unexpected upstream');
  });
  const state={status:'success'},receipt={outcome:'success',git_sha:revision};
  const deploy=()=>releaseDirector(revision,state,{env:{GIT_SHA:revision,ENV_REGION:'us'},publish:async()=>revision,
    loadRuntime:async()=>({createRuntime:()=>({ledger:{settlement:async()=>receipt}})}),f1Pool:pool});
  const before=await countVersions();
  await assert.rejects(deploy(),'不得用手动触发替代 push main');
  run.event='push';run.conclusion='failure';
  await assert.rejects(deploy());
  run.conclusion='success';run.head_sha='0'.repeat(40);
  await assert.rejects(deploy());
  run.head_sha=revision;
  corrupted=true;
  await assert.rejects(deploy());
  corrupted=false;
  receipt.outcome='failed';
  await assert.rejects(deploy());
  receipt.outcome='success';
  assert.equal(await countVersions(),before);
  const result=await deploy();
  const authority=await readF1AuthorityForTask(pool,{canonical_f1_required:true});
  assert.equal(authority.admission_only,false);
  assert.deepEqual(result.f1,{status:'verified',runtime_sha:revision,revision,digest:authority.digest});
  const calls=fetch.mock.callCount();
  assert.deepEqual(await deploy(),result);
  assert.equal(fetch.mock.callCount(),calls);
  assert.equal(await countVersions(),before+1);
});
