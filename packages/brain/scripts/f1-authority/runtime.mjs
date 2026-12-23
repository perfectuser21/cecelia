import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';

const sandboxPath=new URL('./sandbox.mjs',import.meta.url);
const expectedSandbox='88e377d27f5df347d6392f2314970462d4f9b9d82f8c7ddc5e6b6e944989114c';
if(createHash('sha256').update(await fs.readFile(sandboxPath)).digest('hex')!==expectedSandbox)throw Error('F1_PROTECTED_SANDBOX_CHANGED');
const {createF1Sandbox}=await import(sandboxPath);

export async function runF1Layer(layer,{input=Buffer.from('{"seed":15802406}')}={}){
 assert.ok(['scripted','unexpected_observation','exploration'].includes(layer));
 const inputSha256=createHash('sha256').update(input).digest('hex');
 const s=await createF1Sandbox({inputSha256}),trace=[];
 if(s.isolationEvidence)trace.push({name:'actual candidate OS and PostgreSQL isolation refusals',...s.isolationEvidence});
 const query=async(sql,args)=>s.pool.query(sql,args);
 const observe=(name,response,status)=>{
  const body=response.body.versions?{authority:response.body.authority,registration_scope:response.body.registration_scope,
   activity_version_id:response.body.versions.activity.id,workflow_version_id:response.body.versions.workflow.id}:response.body;
  trace.push({name,status:response.status,body});assert.equal(response.status,status,name+': '+JSON.stringify(response.body));return response;
 };
 const callProof=async(authority,change=()=>{})=>{
  const proof=await s.proof(authority,change);
  return s.readHistoricalProof(proof);
 };
 try{
  observe('canonical impact requires authority before any frozen source',await s.client('get','/candidate/authority').query(s.match),409);
  const initial=(await query('SELECT count(*)::int AS count FROM activity_definition_versions')).rows[0].count;
  assert.equal(initial,0);
  observe('wrong registry CAS leaves no version',await s.register({expected_registry_sha256:'0'.repeat(64)}),409);
  assert.equal((await query('SELECT count(*)::int AS count FROM activity_definition_versions')).rows[0].count,0);
  const registered=observe('real Git source and actual PG append',await s.register(),200);
  const authority=await s.authority();
  assert.equal(authority.admission_only,true);
  assert.equal(authority.revision,s.revision);
  assert.equal(authority.activity_version_id,registered.body.authority.activity_version_id);
  const immutable=await query('SELECT current_definition_version_id FROM activities');
  assert.equal(immutable.rows[0].current_definition_version_id,null);
  assert.equal((await query('SELECT assertion_revision FROM activity_cells')).rows[0].assertion_revision,3);
  if(layer==='scripted'){
   const before=await query('SELECT result,xmin::text FROM tasks WHERE id=$1',[s.id]);
   observe('removed independent writer cannot submit a valid proof',
    await s.client('post','/candidate/independent').query(s.match).send({independent_e2e:await s.proof(authority)}),404);
   assert.deepEqual((await query('SELECT result,xmin::text FROM tasks WHERE id=$1',[s.id])).rows,before.rows);
   observe('missing historical proof cannot pass',await s.client('get','/candidate/independent').query(s.match),409);
   const checked=observe('complete three-layer historical proof is readable',await callProof(authority),200);
   assert.equal(checked.body.independent.verdict,'PASS');
   assert.equal(checked.body.independent.base,s.match.base);
   assert.equal(checked.body.independent.head,s.match.head);
   const read=(await query("SELECT result->'independent_e2e' AS proof FROM tasks WHERE id=$1",[s.id])).rows[0].proof;
   assert.deepEqual(read,await s.proof(authority));
   observe('persisted exact head is accepted by canonical candidate route',await s.client('get','/candidate').query(s.match),200);
   observe('same fixed source replays idempotently',await s.register(),200);
   assert.equal((await query('SELECT count(*)::int AS count FROM activity_definition_versions')).rows[0].count,1);
   assert.equal((await query('SELECT count(*)::int AS count FROM workflow_definition_versions')).rows[0].count,1);
   await assert.rejects(query("UPDATE activity_definition_versions SET source_commit=$1",[s.revision]),/定义快照不可变/);
   trace.push({name:'actual migration513 rejects immutable version mutation',rejected:true});
  }else if(layer==='unexpected_observation'){
   await query('UPDATE workflow_activity_refs SET sequence_no=4');
   observe('stale registry cannot accept previously valid proof',await callProof(authority),409);
   observe('unexpected registry movement invalidates old frozen authority',await s.client('get','/candidate/authority').query(s.match),409);
   await query('UPDATE workflow_activity_refs SET sequence_no=3');
   assert.equal((await s.authority()).digest,authority.digest);
   observe('missing F1 proof cannot pass',await callProof(authority,p=>delete p.f1_authority),409);
   observe('missing observed layer cannot pass',await callProof(authority,p=>p.f1_authority.layers.pop()),409);
   observe('developer cannot verify own work',await callProof(authority,p=>p.qa_actor=p.development_actor),409);
   assert.equal((await query('SELECT count(*)::int AS count FROM activity_definition_versions')).rows[0].count,1);
   trace.push({name:'registry/version/readback observations recorded after perturbations',rollback_verified:true});
  }else{
   const mutations=[
    ['missing scripted',p=>p.f1_authority.layers.shift()],
    ['missing unexpected',p=>p.f1_authority.layers.splice(1,1)],
    ['missing exploration',p=>p.f1_authority.layers.pop()],
    ['duplicate layer',p=>p.f1_authority.layers[1]={...p.f1_authority.layers[0]}],
    ['old authority',p=>p.f1_authority.authority_digest='0'.repeat(64)],
    ['old activity version',p=>p.f1_authority.activity_version_id=randomUUID()],
    ['head replay',p=>p.f1_authority.head='f'.repeat(40)],
    ['different input',p=>p.f1_authority.input_sha256='0'.repeat(64)],
    ['different QA identity',p=>p.f1_authority.qa_run_id=randomUUID()],
    ['actual run failure',p=>p.f1_authority.layers[1].exit_code=1],
   ];
   // A bounded exploration shuffles independent perturbations; every actual response is kept.
   let state=Buffer.from(inputSha256,'hex').readUInt32BE(0);
   trace.push({name:'exploration input seed',input_sha256:inputSha256,seed:state});
   for(let index=mutations.length-1;index>0;index--){state=(Math.imul(state,1664525)+1013904223)>>>0;const other=state%(index+1);[mutations[index],mutations[other]]=[mutations[other],mutations[index]];}
   for(const [name,mutate] of mutations)observe('explore '+name,await callProof(authority,mutate),409);
   observe('valid path remains reachable after adverse variants',await callProof(authority),200);
   await query('DELETE FROM harness_impact_contracts');
   await query("UPDATE tasks SET payload=jsonb_set(payload,'{map_scope}','[\"F1\"]'::jsonb)");
   await s.docsCandidate();
   const nonF1Proof=await s.proof(authority,p=>{delete p.f1_authority;p.base=s.match.base;p.head=s.match.head;});
   observe('task-authored F1 flag cannot invent canonical applicability; generic path preserved',
    await s.readHistoricalProof(nonF1Proof),200);
  }
  return {layer,scope:'isolated_http_pg_git',input_sha256:inputSha256,authority_digest:authority.digest,source_revision:s.revision,
   activity_version_id:authority.activity_version_id,workflow_version_id:authority.workflow_version_id,trace,
   note:'Inner proofs are local fixtures for target behavior; outer probe records these actual driver executions. No production QA or product PASS claim.'};
 }finally{await s.close();}
}

export async function runProtectedF1Driver(layer){
 let input=Buffer.alloc(0);
 try{
  input=await fs.readFile(process.env.POTETO_F1_INPUT);
  const result=await runF1Layer(layer,{input});
  process.stdout.write(JSON.stringify({schema_version:'f1-driver-result/v1',layer,scope:'isolated-backend-http-pg',
   input_sha256:result.input_sha256,status:'PASS',trace:result.trace.map(item=>({action:item.name,observed:item}))})+'\n');
 }catch(error){
  process.stdout.write(JSON.stringify({schema_version:'f1-driver-result/v1',layer,scope:'isolated-backend-http-pg',
   input_sha256:createHash('sha256').update(input).digest('hex'),status:'FAIL',
   trace:[{action:'driver_failed',observed:{message:error.message}}]})+'\n');process.exitCode=1;
 }
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
 const result=await runF1Layer(process.argv[2]);process.stdout.write(JSON.stringify(result)+'\n');
}
