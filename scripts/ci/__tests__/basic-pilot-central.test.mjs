import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {centralFixture,sharedCentralFixture} from '../../../packages/brain/src/__tests__/fixtures/central-workflow.js';
import {readImplementationSnapshotInTransaction} from '../../../packages/brain/src/lib/implementation-ci-snapshot.js';
import {loadCentralPlans} from '../../../packages/brain/src/lib/central-workflow-contracts.js';
import {createFixedLocalSourceReader} from '../fixed-local-git.mjs';
import {runPilotReleaseVerification} from '../pilot-release-verification.mjs';
import {foundationFixture,id,snapshotDatabase} from './pilot-foundation.fixture.mjs';

async function pilot(t,{shared=false}={}){
 const {cache:root,put,git,commit,seal}=foundationFixture(t);
 const assertion_ref='scripts/smoke/pilot.sh',marker=join(root,'output-regression');
 put(root,assertion_ref,'#!/bin/bash\nset -e\nprintf verified > output-regression\n');
 const revision=commit(root);
 const fixture=shared?sharedCentralFixture(revision):centralFixture(revision);
 const {readArtifact}=fixture;
 const registrations=(shared?[fixture.consumer,fixture.owner]:[fixture]).map(f=>({...f.registration,capability_id:id(6)}));
 const [{source_repo:repo,source_path,capability_id,capability_code,id:workflow_id,key}]=registrations;
 git(root,'remote','add','origin',`https://github.com/${repo}.git`);
 git(root,'update-ref','refs/remotes/origin/main',revision);
 const [plan]=await loadCentralPlans(registrations,revision,{readArtifact});
 const source={source_repo:repo,source_commit:revision,source_path};
 const activities=[],assertions=[];
 const links=plan.activities.map((item,i)=>{
  const {from,...contract}=item.activity,n=20*i;
  const activity_id=id(n+3),step_id=id(n+4),activity_version_id=id(n+2);
  activities.push({...source,source_path:registrations.find(r=>r.key===from).source_path,id:activity_version_id,activity_id,payload:{
   activity_id,definition_key:from+'.'+contract.key,contract,implementation_bindings:item.bindings,
   steps:[{step_id,locator:{activity_id,step_key:contract.steps[0].key},contract:contract.steps[0]}],
  }});
  for(const step of [null,step_id])assertions.push({id:id(n+(step?11:10)),journey_id:capability_id,step_id:activity_id,
   step_id_ref:step,cell_kind:'scenario',cell_key:'regression:'+assertions.length,assertion_ref,assertion_revision:1});
  return {slot_key:contract.key,source_ref:item.source_ref,sequence_no:i+1,reference_id:id(n+7),activity_id,activity_version_id};
 });
 const workflow={...source,id:id(1),workflow_id,payload:{workflow_id,key,capability_id,contract:plan.contract,activities:links}};
 const workflows=[workflow];
 if(shared)workflows.push({...source,id:id(9),workflow_id:fixture.owner.registration.id,
  source_path:fixture.owner.registration.source_path,payload:{key:fixture.owner.key,contract:fixture.owner.document,capability_id,activities:[]}});
 const scope='zenithjoy',db=snapshotDatabase({repo,B:revision,snapshot:{scope,definitions:{workflows,activities},assertions}});
 const snapshot=await readImplementationSnapshotInTransaction({query(sql){
  if(sql.includes('FROM workflows'))return {rows:registrations.map((w,i)=>({...w,name:w.key,channel:'sample',current_definition_version_id:workflows[i].id}))};
  if(sql.startsWith('WITH RECURSIVE chain'))return {rows:[{id:capability_id,capability_code,parent_journey_id:id(8)}]};
  return db.query(sql);
 }},{scope,repo,revision});
 const run=(s=snapshot,read=readArtifact)=>runPilotReleaseVerification({repoRoot:root,snapshot:seal(s),
  outputDir:join(root,'output'),event:'push',ref:'refs/heads/main',authoringSourceOptions:{readArtifact:read}});
 return {root,snapshot,run,marker,readArtifact,assertion_ref};
}

test('中央发布仅使用固定包中的宿主与业务 Skill，并执行本仓登记回归',async t=>{
 const {root,snapshot,run,marker,assertion_ref}=await pilot(t);
 const {report,receipt}=await run();
 assert.equal(receipt.verdict,'PASS');
 assert.equal(receipt.assertions[0].source_repo,'perfectuser21/zenithjoy-skills');
 assert.equal(report.expected_usages.length,2);
 assert.equal(readFileSync(marker,'utf8'),'verified');
 const read=createFixedLocalSourceReader(root,snapshot.repo);
 const location={repo:snapshot.repo,revision:snapshot.revision,path:assertion_ref};
 assert.deepEqual(read(location),readFileSync(join(root,assertion_ref)));
 assert.throws(()=>read({...location,repo:'perfectuser21/zenithjoy-workspace'}),/FIXED_LOCAL_CROSS_REPO_UNAVAILABLE/);
});

test('中央发布拒绝重新计算摘要的错版、缺件和引用漂移，拒绝后不执行回归',async t=>{
 const {snapshot,run,marker,readArtifact}=await pilot(t);
 for(const [code,change] of [
  ['PILOT_RELEASE_SCOPE_UNSUPPORTED',s=>s.scope='cecelia-kr'],
  ['IMPLEMENTATION_CI_SOURCE_REGISTRY_MISSING',s=>delete s.source_registry],
  ['PILOT_FOUNDATION_WORKFLOW_CONTRACT',(_,w)=>delete w.contract.runtime],
  ['PILOT_FOUNDATION_ACTIVITY',(_,w)=>w.activities[0].sequence_no=2],
  ['PILOT_FOUNDATION_ACTIVITY',(_,w)=>w.activities[0].source_ref='other.inspect'],
  ['PILOT_FOUNDATION_ACTIVITY_CONTRACT',(_,w,a)=>a.contract.name='其他活动'],
  ['PILOT_FOUNDATION_STEP_CONTRACT',(_,w,a)=>a.steps[0].locator.step_key='other'],
  ['PILOT_FOUNDATION_COMPONENT_SET',(_,w,a,b)=>b.splice(b.findIndex(x=>x.purpose==='foundation_host'),1)],
  ['PILOT_FOUNDATION_COMPONENT_SET',(_,w,a,b)=>b.find(x=>x.kind==='skill').resolved_source.revision='b'.repeat(40)],
  ['PILOT_FOUNDATION_COMPONENT_SET',(_,w,a,b)=>b.find(x=>x.kind==='code').revision='f'.repeat(40)],
  ['PILOT_FOUNDATION_COMPONENT_SET',(_,w,a,b)=>b.push(structuredClone(b[0]))],
 ]){
  const s=JSON.parse(JSON.stringify(snapshot)),a=s.definitions.activities[0].payload;
  change(s,s.definitions.workflows[0].payload,a,a.implementation_bindings);
  await assert.rejects(run(s),{code});
 }
 const missing=await readArtifact();
 missing.delete([...missing.keys()].find(path=>path.endsWith('/SKILL.md')));
 await assert.rejects(run(snapshot,async()=>missing),{code:'CENTRAL_BUNDLE_COMPONENT'});
 assert.equal(existsSync(marker),false);
});

test('同一提交的引用方保留共享活动，退役工作流只作取源登记',async t=>{
 const {snapshot,run}=await pilot(t,{shared:true});
 assert.equal(snapshot.status,'verified');
 assert.deepEqual(snapshot.canonical.workflows.map(w=>w.key),['sample_flow']);
 assert.deepEqual(snapshot.definitions.workflows.map(w=>w.payload.key),['sample_flow']);
 assert.deepEqual(snapshot.source_registry.workflows.map(w=>w.key).sort(),['sample_flow','shared_flow']);
 assert.equal(snapshot.definitions.activities[1].payload.definition_key,'shared_flow.prepare');
 assert.equal((await run()).receipt.verdict,'PASS');
 for(const change of [
  (rows,w)=>rows.splice(rows.indexOf(w),1),
  (_,w)=>w.status='active',
  (_,w)=>w.source_path='distribution/workflows/sample_flow.json',
  (_,w)=>w.capability_id=id(99),
  (rows,w)=>rows.push({...w,id:id(99)}),
 ]){
  const s=structuredClone(snapshot),rows=s.source_registry.workflows;
  change(rows,rows.find(w=>w.key==='shared_flow'));
  await assert.rejects(run(s),{code:'IMPLEMENTATION_CI_SOURCE_REGISTRY_OWNER_INVALID'});
 }
});
