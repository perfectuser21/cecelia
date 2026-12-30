import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {centralFixture} from '../../../packages/brain/src/__tests__/fixtures/central-workflow.js';
import {loadCentralPlans} from '../../../packages/brain/src/lib/central-workflow-contracts.js';
import {createFixedLocalSourceReader} from '../fixed-local-git.mjs';
import {runPilotReleaseVerification} from '../pilot-release-verification.mjs';
import {foundationFixture,id} from './pilot-foundation.fixture.mjs';

async function pilot(t){
 const {cache:root,put,git,commit,seal}=foundationFixture(t);
 const assertion_ref='scripts/smoke/pilot.sh',marker=join(root,'output-regression');
 put(root,assertion_ref,'#!/bin/bash\nset -e\nprintf verified > output-regression\n');
 const revision=commit(root);
 const {registration,readArtifact}=centralFixture(revision);
 const {source_repo:repo,source_path,capability_id,capability_code,id:workflow_id,key}=registration;
 const owner={id:workflow_id,key,name:'样本核对',channel:'sample',capability_id,status:registration.status,
  source_repo:repo,source_path,source_capability:key,source_workflow:registration.source_workflow};
 git(root,'remote','add','origin',`https://github.com/${repo}.git`);
 git(root,'update-ref','refs/remotes/origin/main',revision);
 const [plan]=await loadCentralPlans([registration],revision,{readArtifact});
 const [item]=plan.activities,{from,...contract}=item.activity;
 const source={source_repo:repo,source_commit:revision,source_path};
 const activity_id=id(3),step_id=id(4),activity_version_id=id(2);
 const activity={...source,id:activity_version_id,activity_id,payload:{
  activity_id,definition_key:from+'.'+contract.key,contract,implementation_bindings:item.bindings,
  steps:[{step_id,locator:{activity_id,step_key:contract.steps[0].key},contract:contract.steps[0]}],
 }};
 const workflow={...source,id:id(1),workflow_id,payload:{workflow_id,key,capability_id,contract:plan.contract,
  activities:[{slot_key:contract.key,source_ref:null,sequence_no:1,reference_id:id(7),activity_id,activity_version_id}]}};
 const snapshot={schema_version:1,scope:'zenithjoy',repo,revision,status:'verified',gaps:[],
  canonical:{workflows:[owner],journeys:[{id:capability_id,capability_code,parent_journey_id:id(8)}]},
  source_registry:{schema_version:1,purpose:'definition_source_only',repo,workflows:[owner]},
  definitions:{workflows:[workflow],activities:[activity]},
  assertions:[null,step_id].map((step,i)=>({id:id(10+i),journey_id:capability_id,step_id:activity_id,step_id_ref:step,
   cell_kind:'scenario',cell_key:'regression:'+i,assertion_ref,assertion_revision:1}))};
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
