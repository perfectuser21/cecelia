import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import {runPilotReleaseVerification} from '../pilot-release-verification.mjs';
import {foundationFixture,hash} from './pilot-foundation.fixture.mjs';
const run=(f,s=f.snapshot)=>runPilotReleaseVerification({repoRoot:f.root,snapshot:s,outputDir:join(f.root,'output'),event:'push',ref:'refs/heads/main'});
test('真实Pilot CLI接受完整固定A宿主，B不同字节不代替A，回归实际执行且保留原证明格式',async t=>{
 const f=foundationFixture(t),prior=globalThis.fetch;globalThis.fetch=()=>{throw Error('NETWORK_FORBIDDEN');};
 try{const result=await run(f);assert.equal(result.receipt.verdict,'PASS');assert.equal(readFileSync(join(f.root,'output-regression'),'utf8'),'verified');assert.equal(result.report.implementation_source_set,undefined);assert.equal(result.receipt.snapshot_sha256,f.snapshot.snapshot_sha256);}
 finally{globalThis.fetch=prior;}
});
test('真实 Pilot 同样验收只有通用来源的登记 Activity，并运行固定归档的业务回归',async t=>{
 const f=foundationFixture(t,{registered:true});
 const result=await run(f);
 assert.equal(result.receipt.verdict,'PASS');
 assert.equal(result.receipt.snapshot_sha256,f.snapshot.snapshot_sha256);
 assert.equal(readFileSync(join(f.root,'output-regression'),'utf8'),'verified');
});
for(const [label,change] of [
 ['来源缺失',p=>delete p.profile.skill_source],
 ['外部仓',p=>p.profile.skill_source.repository='external/methods'],
 ['错误中央提交',p=>p.profile.skill_source.revision='f'.repeat(40)],
 ['登记范围漂移',p=>p.profile.registered_activity.resource_scope='other'],
 ['缺登记范围',p=>delete p.profile.registered_activity],
 ['入口目录错配',p=>p.contract.workflow='other'],
 ['工具隔离缺失',p=>delete p.profile.skill_runtime.tool_isolation],
 ['能力实现未冻结',p=>p.profile.registered_activity.capabilities.evidence='unfrozen.mjs'],
 ['新旧来源混用',p=>p.profile.leadgen={method_repository:p.profile.skill_source.repository,method_revision:p.profile.skill_source.revision}],
])test(`登记 Activity 的固定来源拒绝${label}`,async t=>{
 const f=foundationFixture(t,{registered:true,profile:change});
 await assert.rejects(run(f),{code:'PILOT_FOUNDATION_SKILL_ORIGIN'});
});
test('登记 Activity 的来源匹配也不能替代真实业务 Skill 摘要',async t=>{
 const f=foundationFixture(t,{registered:true}),s=structuredClone(f.snapshot);
 s.definitions.activities[0].payload.implementation_bindings.at(-1).digest='sha256:'+hash('different');
 await assert.rejects(run(f,f.seal(s)),{code:'PILOT_FOUNDATION_EXECUTED_SKILL'});
});
for(const [label,mutate] of [
 ['非宿主跨版本',s=>{const b=s.definitions.activities[0].payload.implementation_bindings.at(-1);b.revision=s.definitions.activities[0].payload.implementation_bindings[0].revision;}],
 ['宿主缺项',s=>s.definitions.activities[0].payload.implementation_bindings.splice(1,1)],
 ['宿主重复',s=>s.definitions.activities[0].payload.implementation_bindings.push(structuredClone(s.definitions.activities[0].payload.implementation_bindings[0]))],
 ['宿主额外',s=>{const b=structuredClone(s.definitions.activities[0].payload.implementation_bindings[1]);b.path='extra.mjs';s.definitions.activities[0].payload.implementation_bindings.push(b);}],
 ['宿主摘要篡改',s=>s.definitions.activities[0].payload.implementation_bindings[1].digest='sha256:'+'0'.repeat(64)],
 ['profile错摘要',s=>s.definitions.workflows[0].payload.contract.runtime.profile_ref.digest='sha256:'+'0'.repeat(64)],
 ['profile读B冒充A',s=>s.definitions.workflows[0].payload.contract.runtime.profile_ref.revision=s.revision],
 ['标签吞业务Skill',s=>{const b=s.definitions.activities[0].payload.implementation_bindings.at(-1);b.purpose='foundation_host';b.raw.purpose='foundation_host';}],
 ['中央Skill伪造来源',s=>s.definitions.activities[0].payload.implementation_bindings.find(b=>b.purpose&&b.kind==='skill').resolved_source.revision='f'.repeat(40)],
 ['raw声明与normalized不一致',s=>s.definitions.activities[0].payload.implementation_bindings[0].raw.revision=s.revision],
 ['业务Skill错摘要',s=>s.definitions.activities[0].payload.implementation_bindings.at(-1).digest='sha256:'+hash('other')],
 ['未声明workflow宿主',s=>delete s.definitions.workflows[0].payload.contract.runtime],
])test(`真实Pilot拒绝${label}`,async t=>{const f=foundationFixture(t),s=structuredClone(f.snapshot);mutate(s);await assert.rejects(run(f,f.seal(s)));});
test('真实CLI报告沿现有服务端验证链接受；A元组或payload篡改全部拒绝',async t=>{
 const {snapshotDatabase}=await import('./pilot-foundation.fixture.mjs');
 const {readImplementationSnapshotInTransaction}=await import('../../../packages/brain/src/lib/implementation-ci-snapshot.js');
 const {validatePilotReleaseEvidence,preparePilotReleaseValidation}=await import('../../../packages/brain/src/lib/pilot-release-verification.js');
 const f=foundationFixture(t),db=snapshotDatabase(f);
 const s=await readImplementationSnapshotInTransaction(db,{scope:'zenithjoy',repo:f.repo,revision:f.B});assert.equal(s.status,'verified',JSON.stringify(s.gaps));
 const {report,receipt}=await run(f,s),prepared=await preparePilotReleaseValidation(s,report);
 const result=await validatePilotReleaseEvidence(db,report,receipt,s.definitions,prepared);assert.equal(result.assertion_plan_sha256,report.assertion_plan_sha256);
 for(const kind of ['profile','code','skill'])for(const field of ['kind','repo','revision','path','digest']){
  const definitions=structuredClone(s.definitions),bs=definitions.activities[0].payload.implementation_bindings;
  const b=bs.find(b=>b.purpose==='foundation_host'&&(kind==='profile'?b.path===f.profilePath:kind==='code'?b.path===f.host:b.kind==='skill'));
  b[field]=({kind:'raw',repo:'evil/repo',revision:'e'.repeat(40),path:'wrong.mjs',digest:'sha256:'+'e'.repeat(64)})[field];
  await assert.rejects(validatePilotReleaseEvidence(db,report,receipt,definitions,prepared),/部署定义不是完整已验证计划/);
 }
 const changed=structuredClone(s.definitions);changed.activities[0].payload.contract.key='different';
 await assert.rejects(validatePilotReleaseEvidence(db,report,receipt,changed,prepared));
 await assert.rejects(validatePilotReleaseEvidence(db,report,{...receipt,snapshot_sha256:'0'.repeat(64)},s.definitions,prepared));
});
for(const [label,options] of [
 ['中央锁版本漂移',{lock:l=>({...l,loader_sha256:'b'.repeat(64)})}],
 ['实际宿主固定字节与profile摘要不符',{profile:p=>{p.profile.files['services/phone-adb-controller/host.mjs']='0'.repeat(64);}}],
 ['执行Skill不是业务Skill',{profile:p=>{p.profile.skill_runtime.activities.run.skill='services/phone-adb-controller/skills/other/SKILL.md';}}],
 ['profile活动集合错位',{profile:p=>{p.contract.activities[0].key='other';}}],
])test(`实际Git拒绝${label}`,async t=>{const f=foundationFixture(t,options);await assert.rejects(run(f));});

test('原生主 Skill 与活动 Skill 都来自固定中央仓时可以完成实际发布回归',async t=>{
 const f=foundationFixture(t,{native:true});
 assert.equal((await run(f)).receipt.verdict,'PASS');
});
for(const [name,mutate] of [
 ['代码适配器',p=>{p.adapter='adapter.mjs';}],
 ['执行工具限制',p=>{p.skill_runtime.tool_isolation='registered_only';}],
 ['未声明的活动 checker',p=>{p.skill_runtime.activities.run.checker={};}],
 ['错误中央源',p=>{p.skill_source.revision='0'.repeat(40);}],
 ['工作流身份变更',p=>{p.workflow_agent.workflow_skill=p.skill_runtime.activities.run.skill;}],
 ['中央 Skill 声明的支持材料未冻结',p=>{delete p.files['services/phone-adb-controller/skills/demo/references/method.md'];}],
 ['额外冻结的脚本',p=>{p.files['arbitrary.mjs']='a'.repeat(64);}],
])test('纯 Skill 发布拒绝'+name,async t=>{
 const f=foundationFixture(t,{native:true,profile:doc=>mutate(doc.profile)});
 await assert.rejects(run(f));
});

test('已登记的混合主 Agent 仍按原适配器与冻结的钩子验收',async t=>{
 const f=foundationFixture(t,{registered:true,hybrid:true});
 assert.equal((await run(f)).receipt.verdict,'PASS');
});
test('冻结定义中的纯 Skill 不能靠在 profile 伪造旧钩子改走兼容分支',async t=>{
 const f=foundationFixture(t,{native:true,profile:doc=>{doc.profile.workflow_agent.resource_provider='runtime.mjs';}});
 await assert.rejects(run(f));
});
test('旧混合声明必须与 profile 的钩子完全一致',async t=>{
 const f=foundationFixture(t,{registered:true,hybrid:true,profile:doc=>{delete doc.profile.workflow_agent.resource_provider;}});
 await assert.rejects(run(f));
});

const sharedReadback='services/phone-adb-controller/registered-activity/business-readback-verifier.mjs';
test('固定的共享结单核验器原文作为唯一代码组件随原生 Skill 发布',async t=>{
 const f=foundationFixture(t,{native:true,nativeVerifier:sharedReadback});
 assert.equal((await run(f)).receipt.verdict,'PASS');
});
for(const [label,file,mutate] of [
 ['其他核验代码', 'services/phone-adb-controller/registered-activity/other.mjs'],
 ['错误核验代码摘要',sharedReadback,p=>{p.files[sharedReadback]='f'.repeat(64);}],
 ['夹带适配器',sharedReadback,p=>{p.adapter=sharedReadback;}],
 ['夹带活动执行器',sharedReadback,p=>{p.skill_runtime.activities.run.executor=sharedReadback;}],
 ['夹带执行提供者',sharedReadback,p=>{p.workflow_agent.resource_provider=sharedReadback;}],
]){
 test('原生结单来源拒绝'+label,async t=>{
  const f=foundationFixture(t,{native:true,nativeVerifier:file,profile:doc=>mutate?.(doc.profile)});
  await assert.rejects(run(f));
 });
}

test('独立版本的活动按固定档案执行，默认版本不同仍通过 CLI 与 Brain 读回',async t=>{
 const {snapshotDatabase}=await import('./pilot-foundation.fixture.mjs');
 const {readImplementationSnapshotInTransaction}=await import('../../../packages/brain/src/lib/implementation-ci-snapshot.js');
 const {validatePilotReleaseEvidence,preparePilotReleaseValidation}=await import('../../../packages/brain/src/lib/pilot-release-verification.js');
 const f=foundationFixture(t,{native:true,archived:true}),db=snapshotDatabase(f);
 const s=await readImplementationSnapshotInTransaction(db,{scope:'zenithjoy',repo:f.repo,revision:f.B});
 const {report,receipt}=await run(f,s);
 const prepared=await preparePilotReleaseValidation(s,report);
 const plan=await validatePilotReleaseEvidence(db,report,receipt,s.definitions,prepared);
 assert.equal(plan.assertion_plan_sha256,report.assertion_plan_sha256);
 assert.equal(receipt.verdict,'PASS');
});
for(const [label,pins] of [['缺清单',false],['缺本条',{douyin_video_discovery:'a'.repeat(40)}],['指错版本',{douyin_video_processing:'f'.repeat(40)}]]){
 test('独立版本拒绝'+label,async t=>{
  const f=foundationFixture(t,{native:true,archived:true,pins});
  await assert.rejects(run(f));
 });
}
for(const [label,mutate] of [
 ['错档案',b=>b.revision='0'.repeat(40)],
 ['错内容',b=>b.digest='sha256:'+hash('other')],
 ['错版本',b=>b.version='2.0.0'],
 ['伪造中央来源',b=>b.resolved_source.revision='c'.repeat(40)],
 ['缺原始版本',b=>delete b.raw.revision],
])test('独立版本拒绝'+label,async t=>{
 const f=foundationFixture(t,{native:true,archived:true}),s=structuredClone(f.snapshot);
 mutate(s.definitions.activities[0].payload.implementation_bindings.at(-1));
 await assert.rejects(run(f,f.seal(s)));
});
