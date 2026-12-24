import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import yaml from 'js-yaml';
import {commandsFor} from '../run-basic-check.mjs';
import {REQUIRED_JOBS,checkResults} from '../check-basic-results.mjs';

const workflow=yaml.load(readFileSync(new URL('../../../.github/workflows/ci.yml',import.meta.url),'utf8'));
const expected=[...Array.from({length:6},(_,i)=>({component:'brain-unit',shard:i+1})),
  ...['brain-integration','image','ops','scripts'].map(component=>({component}))];

test('实际CI固定执行10个现役核心检查，不依赖plan或变更路径',()=>{
  assert.equal(workflow.jobs.plan,undefined);
  assert.equal(workflow.jobs.checks.needs,undefined);
  assert.deepEqual(workflow.jobs.checks.strategy.matrix,{include:expected});
  for(const row of expected)assert.ok(commandsFor(row.component,row.shard).length);
  assert.deepEqual(workflow.jobs['ci-passed'].needs,['security','checks','runtime-integration','codeql']);
  assert.deepEqual(REQUIRED_JOBS,workflow.jobs['ci-passed'].needs);
  for(const failed of REQUIRED_JOBS)for(const result of ['failure','skipped','cancelled']){
    const needs=Object.fromEntries(REQUIRED_JOBS.map(id=>[id,{result:id===failed?result:'success'}]));
    assert.throws(()=>checkResults(needs),new RegExp(failed));
  }
});

test('Ops不因遗留调用者传入Brain路径裁掉预览、凭据或部署回归',()=>{
  const full=commandsFor('ops');
  const brain=commandsFor('ops',undefined,{paths:['packages/brain/src/task-router.js']});
  assert.deepEqual(brain,full);
  for(const part of ['/preview-','/credentials/','/dashboard-release-'])
    assert.ok(full.some(step=>step.args.some(arg=>arg.includes(part))),part);
});

test('版本递增只由scripts矩阵执行，保持事件真实base/head',()=>{
  const gates=Object.entries(workflow.jobs).flatMap(([id,job])=>(job.steps??[])
    .filter(step=>step.run?.includes('check-brain-version-bump.sh')).map(step=>({id,step})));
  assert.equal(gates.length,1);
  assert.equal(gates[0].id,'checks');
  assert.equal(gates[0].step.if,"matrix.component == 'scripts' && (github.event_name == 'pull_request' || github.event_name == 'push')");
  assert.deepEqual(gates[0].step.env,{BASE_REF:'${{ github.event.pull_request.base.sha || github.event.before }}',HEAD_REF:'${{ github.event.pull_request.head.sha || github.sha }}'});
  assert.equal(gates[0].step.run,'bash scripts/ci/check-brain-version-bump.sh');
});

test('scripts 必需作业执行完整 Director 回归',()=>{
  const steps=commandsFor('scripts').filter(step=>step.args.includes('__tests__/director.test.js'));
  assert.equal(steps.length,1);
  assert.ok(steps[0].cwd.endsWith('/packages/mcp-readonly'));
  assert.equal(steps[0].command,'npm');
  assert.deepEqual(steps[0].args,['test','--','__tests__/director.test.js','__tests__/director-projects.test.js','__tests__/director-reads.test.js','--reporter=verbose']);
});

test('MCP保留显式执行入口，不自动加入核心；旧API无独立核心构建',()=>{
  assert.ok(!expected.some(row=>row.component==='mcp'));
  assert.ok(commandsFor('mcp').every(step=>step.cwd.endsWith('/packages/mcp-readonly')));
  assert.throws(()=>commandsFor('api'),/未知/);
  assert.deepEqual(commandsFor('dashboard').map(step=>step.cwd.split('/').slice(-2).join('/')),['apps/api','apps/dashboard','apps/dashboard']);
});


test('image没有宿主依赖消费者，其余核心矩阵必须先安装根锁定依赖',()=>{
  const job=workflow.jobs.checks;
  const install=job.steps.find(step=>step.name==='Install locked dependencies');
  assert.equal(install.if,"matrix.component != 'image'");
  assert.equal(install.run,'npm ci --ignore-scripts --no-audit --no-fund');
  assert.equal(install['working-directory']??'.','.');
  assert.ok(job.steps.indexOf(install)<job.steps.findIndex(step=>step.name==='Run actual checks'));
  assert.deepEqual(commandsFor('image').map(({command,args})=>({command,args})),[
    {command:'docker',args:['build','-f','packages/brain/Dockerfile','-t','cecelia-brain:ci-basic','.']},
    {command:'node',args:['scripts/ci/test-qa-replay-image.mjs','cecelia-brain:ci-basic']},
    {command:'bash',args:['scripts/ci/check-registered-coding-image.sh','cecelia-brain:ci-basic']},
    {command:'docker',args:['run','--rm','--network','none','-e',`EXPECTED_NODE_MAJOR=${process.versions.node.split('.')[0]}`,'--entrypoint','node','cecelia-brain:ci-basic','--input-type=module','-e','import assert from "node:assert/strict";assert.equal(Number(process.versions.node.split(".")[0]),Number(process.env.EXPECTED_NODE_MAJOR),"Brain image Node major must match CI")']},
    {command:'docker',args:['run','--rm','--entrypoint','docker','cecelia-brain:ci-basic','buildx','version']},
    {command:'docker',args:['run','--rm','--entrypoint','node','cecelia-brain:ci-basic','--input-type=module','-e','import {computeBundleDigest} from "./scripts/native-agent/bundle.mjs";if(!/^[a-f0-9]{64}$/.test(computeBundleDigest("/app")))process.exit(1);await import("./scripts/native-agent/staging-business.mjs");await import("./src/__tests__/helpers/native-agent-host-fixture.js")']},
    {command:'docker',args:['run','--rm','--network','none','--read-only','--tmpfs','/tmp:rw,size=256m','-e','CANDIDATE_NOEXEC_CONTRACT=1','--entrypoint','node','cecelia-brain:ci-basic','--test','scripts/native-agent/__tests__/candidate-fixture.node-test.mjs']},
  ]);
});
