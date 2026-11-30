import { afterEach,expect,it,vi } from 'vitest';
import { mkdtempSync,writeFileSync,mkdirSync,rmSync,readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync,spawnSync } from 'node:child_process';
import { collectGovernanceEvidence,applyGovernanceCoverage } from '../../../../../scripts/ci/registry-lint.mjs';
import { runImplementationGate } from '../../../../../scripts/ci/implementation-gate.mjs';

import { assertImplementationReport } from '../implementation-report.js';
import { GOVERNANCE_CHECKS,GOVERNANCE_POLICY_SHA256 } from '../implementation-ci-governance.js';
const roots=[];
afterEach(()=>{vi.unstubAllEnvs();for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});
function fixture() {
  const root=mkdtempSync(join(tmpdir(),'implementation-ci-'));roots.push(root);
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  git('init','-q');git('config','user.email','ci@example.invalid');git('config','user.name','ci');git('remote','add','origin','https://github.com/example/repo.git');
  mkdirSync(join(root,'scripts/smoke'),{recursive:true});writeFileSync(join(root,'scripts/smoke/lock.sh'),'#!/bin/bash\nset -e\nprintf tested > actual-output\n');
  writeFileSync(join(root,'controller.js'),'old');git('add','.');git('commit','-qm','base');const base=git('rev-parse','HEAD');
  writeFileSync(join(root,'controller.js'),'new');git('add','.');git('commit','-qm','head');const head=git('rev-parse','HEAD');
  const side=revision=>({revision,graph_snapshot:{repo:'example/repo',source_revision:revision,digest:'a'.repeat(64)},projection:{projection_run_id:'11111111-1111-4111-8111-111111111111',manifest_version_id:'22222222-2222-4222-8222-222222222222',manifest_digest:'b'.repeat(64),projection_digest:'c'.repeat(64)},definition_versions:{workflows:[{id:'33333333-3333-4333-8333-333333333333',payload_sha256:'d'.repeat(64)}],activities:[{id:'44444444-4444-4444-8444-444444444444',payload_sha256:'e'.repeat(64)}]},gaps:[],traversal:{truncated:false}});
  const report={source:{repo:'example/repo',base_revision:base,head_revision:head,changed_files:[{path:'controller.js'}]},base:side(base),head:side(head),mapping_status:'verified',gaps:[],affected_usages:[{workflow_id:'workflow',reference_id:'usage',activity_id:'activity',capability_ids:['capability'],evidence:[{capability_id:'capability',activity_id:'activity'}]}],required_assertions:[{assertion_ref:'scripts/smoke/lock.sh',source_repo:'example/repo',capability_ids:['capability'],source_bindings:[{journey_step_link_id:'link',assertion_revision:1,activity_id:'activity',capability_id:'capability'}],command:'touch MUST_NOT_EXECUTE'}]};
  report.unclaimed_paths=[];
  for(const key of ['base','head'])report[key].file_coverage=[{change_index:0,path:'controller.js',matched_paths:['controller.js'],truncated:false}];
  return {root,report,git};
}
function refreshCoverage(report){for(const side of ['base','head'])report[side].file_coverage=report.source.changed_files.map((item,index)=>({change_index:index,path:side==='base'?item.old_path||item.path:item.path,matched_paths:['controller.js'],truncated:false}));}
it('真git diff与固定报告对账，只执行本仓测试，HTTP command不执行并保留来源收据',async()=>{
  const {root,report}=fixture();const receipt=await runImplementationGate({repoRoot:root,report});
  expect(receipt.verdict).toBe('PASS');expect(readFileSync(join(root,'actual-output'),'utf8')).toBe('tested');
  expect(receipt.assertions[0]).toMatchObject({assertion_ref:'scripts/smoke/lock.sh',exit_code:0,source_bindings:report.required_assertions[0].source_bindings});
  expect(receipt.report_sha256).toMatch(/^[a-f0-9]{64}$/);expect(receipt.assertions[0].test_sha256).toMatch(/^[a-f0-9]{64}$/);
});
it.each(['unknown','gap','truncated','empty-tests','foreign-test','wrong-head','missing-diff'])('证据缺口或串版本不能放行：%s',async reason=>{
  const {root,report}=fixture();
  if(reason==='unknown')report.mapping_status='unknown';
  if(reason==='gap')report.gaps.push({code:'registration_missing'});
  if(reason==='truncated')report.base.traversal.truncated=true;
  if(reason==='empty-tests')report.required_assertions=[];
  if(reason==='foreign-test')report.required_assertions[0].source_repo='another/repo';
  if(reason==='wrong-head')report.source.head_revision='0'.repeat(40);
  if(reason==='missing-diff')report.source.changed_files=[];
  await expect(runImplementationGate({repoRoot:root,report})).rejects.toThrow();
});
it('本地测试内容已改不能冒充提交时的测试',async()=>{
  const {root,report}=fixture();writeFileSync(join(root,'scripts/smoke/lock.sh'),'exit 0');
  await expect(runImplementationGate({repoRoot:root,report})).rejects.toThrow(/SOURCE_STATE|DIRTY/);
});
it('真实CLI输出可回读收据，测试非零时进程非零退出',()=>{
  const {root,report,git}=fixture();
  const cli=fileURLToPath(new URL('../../../../../scripts/ci/implementation-gate.mjs',import.meta.url));
  const input=join(root,'report.json'),output=join(root,'receipt.json');
  writeFileSync(input,JSON.stringify(report));
  const run=()=>spawnSync(process.execPath,[cli,'--repo-root',root,'--report',input,'--output',output],{encoding:'utf8'});
  expect(run().status).toBe(0);expect(JSON.parse(readFileSync(output,'utf8')).verdict).toBe('PASS');
  writeFileSync(join(root,'scripts/smoke/lock.sh'),'exit 9\n');git('add','scripts/smoke/lock.sh');git('commit','-qm','fail-test');
  report.source.head_revision=git('rev-parse','HEAD');report.head.revision=report.source.head_revision;report.head.graph_snapshot.source_revision=report.source.head_revision;report.source.changed_files.push({path:'scripts/smoke/lock.sh'});
  refreshCoverage(report);writeFileSync(input,JSON.stringify(report));expect(run().status).toBe(1);expect(JSON.parse(readFileSync(output,'utf8')).assertions[0].exit_code).toBe(9);
});
it('测试进程不继承外部BASH_ENV启动脚本',async()=>{
  const {root,report}=fixture();const startup=join(root,'foreign-startup.sh');writeFileSync(startup,'exit 73\n');vi.stubEnv('BASH_ENV',startup);
  const receipt=await runImplementationGate({repoRoot:root,report});expect(receipt.verdict).toBe('PASS');expect(receipt.assertions[0].exit_code).toBe(0);
});
it('测试篡改后续测试时立即FAIL并停止，不能以旧字节hash记录PASS',async()=>{
  const {root,report,git}=fixture();
  writeFileSync(join(root,'scripts/smoke/lock.sh'),"printf 'exit 0\\n' > scripts/smoke/next.sh\n");writeFileSync(join(root,'scripts/smoke/next.sh'),'exit 88\n');
  git('add','scripts/smoke');git('commit','-qm','two-tests');report.source.head_revision=git('rev-parse','HEAD');report.head.revision=report.source.head_revision;report.head.graph_snapshot.source_revision=report.source.head_revision;
  report.source.changed_files.push({path:'scripts/smoke/lock.sh'},{path:'scripts/smoke/next.sh'});
  report.required_assertions.push({...report.required_assertions[0],assertion_ref:'scripts/smoke/next.sh'});
  refreshCoverage(report);
  const receipt=await runImplementationGate({repoRoot:root,report});expect(receipt.verdict).toBe('FAIL');expect(receipt.assertions).toHaveLength(1);
  expect(receipt.assertions[0].error).toBe('IMPACT_SOURCE_CHANGED_DURING_TEST');
});
it.each(['empty-projection','fake-graph-digest','wrong-activity-coverage'])('不接受空证据和同能力另一活动的测试：%s',async reason=>{
  const {root,report}=fixture();
  if(reason==='empty-projection')report.base.projection={};
  if(reason==='fake-graph-digest')report.head.graph_snapshot.digest='x';
  if(reason==='wrong-activity-coverage')report.required_assertions[0].source_bindings[0].activity_id='another-activity';
  await expect(runImplementationGate({repoRoot:root,report})).rejects.toThrow();
});
it('Activity级回归不能冒充指定Step的回归',async()=>{
  const {root,report}=fixture();report.affected_usages[0].evidence[0].assertion_step_ids=['55555555-5555-4555-8555-555555555555'];
  await expect(runImplementationGate({repoRoot:root,report})).rejects.toThrow('IMPACT_REGRESSION_MISSING');
});
it.each(['missing','uncovered','empty-impact'])('逐文件覆盖证据与非空影响不能由整体verified代替：%s',async kind=>{
  const {root,report}=fixture();
  if(kind==='missing')delete report.base.file_coverage;
  if(kind==='uncovered')for(const side of ['base','head'])report[side].file_coverage[0].matched_paths=[];
  if(kind==='empty-impact'){report.affected_usages=[];report.required_assertions=[];}
  await expect(runImplementationGate({repoRoot:root,report})).rejects.toThrow();
});
it('固定快照确证删除最后Activity仍执行base消费者回归',async()=>{
  const {root,report}=fixture();report.head.definition_versions.activities=[];report.head.impact_status='known_removed';
  report.head.removal_evidence=[{workflow_id:'workflow',reference_id:'usage',activity_id:'activity',head_workflow_definition_version_id:report.head.definition_versions.workflows[0].id}];
  const receipt=await runImplementationGate({repoRoot:root,report});expect(receipt.verdict).toBe('PASS');expect(receipt.assertions).toHaveLength(1);
});
it('真测试非零退出保留FAIL收据而不是映射成功冒充验证成功',async()=>{
  const {root,report,git}=fixture();writeFileSync(join(root,'scripts/smoke/lock.sh'),'exit 7\n');git('add','.');git('commit','-qm','fail-test');
  report.source.head_revision=git('rev-parse','HEAD');report.head.revision=report.source.head_revision;report.head.graph_snapshot.source_revision=report.source.head_revision;report.source.changed_files.push({path:'scripts/smoke/lock.sh'});
  refreshCoverage(report);
  const receipt=await runImplementationGate({repoRoot:root,report});expect(receipt.verdict).toBe('FAIL');expect(receipt.assertions[0].exit_code).toBe(7);
});

it('治理分类重读真实git字节，PR不能把依赖变化或替换校验脚本伪装治理',()=>{
  const {root,report,git}=fixture();git('remote','set-url','origin','https://github.com/perfectuser21/cecelia.git');
  mkdirSync(join(root,'scripts'),{recursive:true});writeFileSync(join(root,'DEFINITION.md'),'v1');
  writeFileSync(join(root,'package-lock.json'),JSON.stringify({version:'1',dependencies:{x:'1'}}));
  writeFileSync(join(root,'scripts/facts-check.mjs'),'process.exit(0)');git('add','.');git('commit','-qm','governance-base');const base=git('rev-parse','HEAD');
  writeFileSync(join(root,'DEFINITION.md'),'v2');writeFileSync(join(root,'package-lock.json'),JSON.stringify({version:'2',dependencies:{x:'2'}}));
  git('add','.');git('commit','-qm','governance-head');
  const source={repo:'perfectuser21/cecelia',base_revision:base,head_revision:git('rev-parse','HEAD'),changed_files:[{path:'DEFINITION.md'},{path:'package-lock.json'}]};
  const evidence=collectGovernanceEvidence(root,source,{runChecks:false});expect(evidence.files.map(f=>f.path)).toEqual(['DEFINITION.md']);
  expect(()=>collectGovernanceEvidence(root,source)).toThrow('受信版本不同');
});

it('纯治理仅在PR准入且完整固定快照时允许零业务回归，main与额外业务路径仍阻断',()=>{
 const {report}=fixture();report.source.repo='perfectuser21/cecelia';report.source.changed_files=[{path:'DEFINITION.md'}];
 report.affected_usages=[];report.required_assertions=[];report.ci_context={purpose:'admission_only'};
 report.gaps=[{code:'changed_file_unclaimed',path:'DEFINITION.md'},...['base','head'].map(side=>({code:'implementation_mapping_missing',side}))];report.unclaimed_paths=[{path:'DEFINITION.md'}];
 for(const side of ['base','head']){report[side].affected_usages=[];report[side].gaps=[{code:'implementation_mapping_missing'}];report[side].file_coverage=[{change_index:0,path:'DEFINITION.md',matched_paths:[],truncated:false}];}
 const hash='a'.repeat(64),evidence={source:report.source,policy_sha256:GOVERNANCE_POLICY_SHA256,files:[{path:'DEFINITION.md',kind:'governance',base_sha256:hash,head_sha256:hash}],
 checks:GOVERNANCE_CHECKS.map(r=>({id:r.id,path:r.path,exit_code:0,script_sha256:hash,stdout_sha256:hash,stderr_sha256:hash}))};
 const main=structuredClone(report);main.ci_context.purpose='release';
 applyGovernanceCoverage(report,evidence);expect(()=>assertImplementationReport(report)).not.toThrow();expect(report.impact_status).toBe('governance_only');
 applyGovernanceCoverage(main,evidence);expect(()=>assertImplementationReport(main)).toThrow();
 report.head.graph_snapshot=null;expect(()=>assertImplementationReport(report)).toThrow('IMPACT_SNAPSHOT_UNKNOWN');
});

it('Canvas Bun 输出的成功摘要没有本轮报告时不能作为通过证据', async () => {
  const { runCanvasBunAssertion } = await import('../../../../../scripts/ci/canvas-bun-assertion.mjs');
  const result = await runCanvasBunAssertion(process.execPath, [
    '-e', 'console.error(" 3 pass\\n 0 fail")', '--',
  ], { encoding: 'utf8', timeout: 10000 });
  expect(result.execution.status).toBe(0);
  expect(result.execution.stderr).toContain('3 pass');
  expect(result.report.error).toBe('IMPACT_BUN_ASSERTION_REPORT_MISSING');
});

it('Canvas Bun 报告须含同一固定文件中两个实际混剪用例和有效场景计数', async () => {
  const { validateCanvasBunReport } = await import('../../../../../scripts/ci/canvas-bun-assertion.mjs');
  const path = 'apps/server/src/utils/plugins/trustedNodeInitialization.test.ts';
  const cases = [
    'five ordered groups produce 108 distinct combinations and can stop after 102',
    'resumes after the last persisted result, and refuses empty groups or an invalid limit',
  ];
  const report = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="2" assertions="8" failures="0" skipped="0">
  <testsuite name="${path}" file="${path}" tests="2" assertions="8" failures="0" skipped="0">
    <testcase name="${cases[0]}" file="${path}" line="155" assertions="4" />
    <testcase name="${cases[1]}" file="${path}" line="165" assertions="4" />
  </testsuite>
</testsuites>`;
  expect(validateCanvasBunReport(report)).toEqual({ passed: 2, skipped: 0, cases });
  for (const invalid of [
    report.replace(cases[0], 'different case'),
    report.replace(cases[1], cases[0]),
    report.replace('line="165"', 'line="166"'),
    report.replace('failures="0"', 'failures="1"'),
    report.replace('tests="2"', 'tests="6"'),
    report.replace('assertions="4" />', 'assertions="0"><skipped /></testcase>'),
    report.replace(`name="${path}"`, 'name="somewhere-else"'),
    report + '<testsuite/>',
  ]) expect(() => validateCanvasBunReport(invalid)).toThrow('IMPACT_BUN_ASSERTION_REPORT_INVALID');
});
