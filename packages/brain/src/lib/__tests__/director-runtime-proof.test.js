import { expect, it, vi } from 'vitest';
import { currentRelease } from '../poteto-playbooks.js';
import { verifyDirectorRuntime } from '../director-runtime-proof.js';

const task = {
  id: '507868e0-5757-4330-9b48-50fdede319a5', project_id: 'b55270d7-c3c3-4b94-9fa3-8ec55b44c8f1',
  result: { ship_candidate: { task_id: '507868e0-5757-4330-9b48-50fdede319a5',
    repo: 'perfectuser21/cecelia', head_sha: 'a'.repeat(40), pr_number: 7428,
    pr_url: 'https://github.com/perfectuser21/cecelia/pull/7428' } },
};
const pr = { url: task.result.ship_candidate.pr_url, mergedAt: '2026-01-01T00:00:00Z', mergeCommit: { oid: 'b'.repeat(40) }, headRefOid: 'a'.repeat(40) };
const version = 'c'.repeat(40);
const invocation = 'd'.repeat(32);
const git_sha = 'e'.repeat(40);
const settlement = {
  git_sha, outcome: 'success', business_readback: { status: 'passed' },
  deployment_id: '58ed5b24-48cc-46f6-8ff2-26f117e68726', confirmed_at: '2026-01-01T00:01:00Z',
};
const deployment = { status: 'success', git_sha, settled: true, settlement };
const check = (overrides = {}) => verifyDirectorRuntime(task, pr, {
  env: { GIT_SHA: git_sha, ENV_REGION: 'us' }, observe: async () => ({ version, invocation, events: [] }),
  release: async () => deployment, changed: () => false, probe: async () => ({ reversible: 4, protected: 2, automationDenied: true }),
  ...overrides,
});

it('正式发布的现役后继版通过实际工具核验后可验收，不生成投递回执', async () => {
  const observe = vi.fn(async () => ({ version, invocation }));
  const proof = await check({ observe });
  expect(observe).toHaveBeenCalledWith();
  expect(proof).toMatchObject({ director_sha: version, brain_sha: git_sha, deployment_id: settlement.deployment_id });
  expect(proof).not.toHaveProperty('director_delivery');
});

it.each([
  { outcome: 'recovered' }, { git_sha: version }, { confirmed_at: '2025-12-31T23:59:00Z' },
  { deployment_id: null }, { business_readback: { status: 'failed' } },
])('正式发布收据不符时不执行现役探测 %j', async patch => {
  const probe = vi.fn();
  await expect(check({ release: async () => ({ ...deployment, settlement: { ...settlement, ...patch } }), probe }))
    .rejects.toMatchObject({ code: 'DIRECTOR_RELEASE_UNVERIFIED' });
  expect(probe).not.toHaveBeenCalled();
});

it('进程未核实、主线不含候选或授权行为退化都不能验收', async () => {
  for (const overrides of [
    { observe: async () => ({ version }) },
    { changed: () => true },
    { probe: async () => { throw Error('merge-base'); } },
    { probe: async () => ({ reversible: 4, protected: 2, automationDenied: false }) },
  ]) await expect(check(overrides)).rejects.toMatchObject({ code: 'DIRECTOR_RUNTIME_UNVERIFIED' });
});


it.each([
  { settled: false }, { status: 'running' }, { git_sha: version },
])('拒绝未结算或运行版本不符的发布 %j', async patch => {
  await expect(check({ release: async () => ({ ...deployment, ...patch }) }))
    .rejects.toMatchObject({ code: 'DIRECTOR_RELEASE_UNVERIFIED' });
});

it('候选不属于原任务时不探测宿主', async () => {
  const release = vi.fn();
  await expect(verifyDirectorRuntime({ ...task, id: task.project_id }, pr,
    { env: { GIT_SHA: git_sha, ENV_REGION: 'us' }, release })).rejects.toMatchObject({ code: 'DIRECTOR_REQUEST_MISMATCH' });
  expect(release).not.toHaveBeenCalled();
});

it('无项目原单证明绑定任务、原路由与真实运行版本', async () => {
  const { verifyProjectlessDirectorRuntime } = await import('../director-runtime-proof.js');
  const original = { ...task, project_id: null, status:'in_progress', task_type:'dev', executor_kind:'headed-session',
    claimed_by:'owner', payload:{routing_receipt_id:'31e4b46a-d673-4dc6-a535-28e90bb92be6'} };
  const options = { env:{ GIT_SHA:git_sha, ENV_REGION:'us' }, observe:async()=>({version,invocation}),
    release:async()=>deployment, changed:()=>false,
    probe:async()=>({projectless:true,schema:true,crossProjectDenied:true}) };
  const proof=await verifyProjectlessDirectorRuntime(original,pr,options);
  expect(proof).toMatchObject({task_id:original.id,route_id:original.payload.routing_receipt_id,actor:'owner',
    head_sha:pr.headRefOid,merge_sha:pr.mergeCommit.oid,pr_number:7428,director_sha:version});
  expect(proof).not.toHaveProperty('director_delivery');
  for (const patch of [{project_id:task.project_id},{claimed_by:'$(id)'},{status:'queued'},
    {payload:{routing_receipt_id:'invalid'}}]) {
    await expect(verifyProjectlessDirectorRuntime({...original,...patch},pr,options))
      .rejects.toMatchObject({code:'DIRECTOR_REQUEST_MISMATCH'});
  }
  await expect(verifyProjectlessDirectorRuntime(original,pr,{...options,
    probe:async()=>({projectless:true,schema:true,crossProjectDenied:false})}))
    .rejects.toMatchObject({code:'DIRECTOR_RUNTIME_UNVERIFIED'});
});

it('原生有头单读取原 PR 与独立实跑证据，保留运行与身份核验', async () => {
  const { verifyProjectlessDirectorRuntime } = await import('../director-runtime-proof.js');
  const base = 'b'.repeat(40);
  const original = {
    id:task.id, project_id:null, status:'in_progress', task_type:'dev', executor_kind:'headed-session',
    claimed_by:'owner', payload:{routing_receipt_id:'31e4b46a-d673-4dc6-a535-28e90bb92be6',
      headed_manual:'true', orchestrator:'headed-session', work_kind:'coding_mutation', repo:'cecelia',
      branch:'cp-projectless', base_sha:base},
    result:{actor:'owner', head_sha:pr.headRefOid, pr_url:pr.url, facts:['已验证交付'],
      coding_pathway_selection:{actor:'owner', playbook:'feature', source_revision:currentRelease.revision,
        intent:'交付原单', acceptance:['核对交付']},
      evidence:[{head_sha:pr.headRefOid, base_sha:base, verifier:'reviewer', result:'PASS',
        command:'npm test', path:pr.url+'#issuecomment-123'}]},
  };
  const probe = vi.fn(async()=>({projectless:true,schema:true,crossProjectDenied:true}));
  const options = {env:{GIT_SHA:git_sha,ENV_REGION:'us'}, observe:async()=>({version,invocation}),
    release:async()=>deployment, changed:()=>false, probe};
  const verify = row => verifyProjectlessDirectorRuntime(row,pr,options);
  await expect(verify(original)).resolves.toMatchObject({task_id:task.id,head_sha:pr.headRefOid,pr_number:7428,
    route_id:original.payload.routing_receipt_id,actor:'owner',director_sha:version,merge_sha:pr.mergeCommit.oid});
  for (const patch of [{claimed_by:'other'}, {project_id:task.project_id},
    {payload:{...original.payload,director_request:true}}, {payload:{...original.payload,current_run_id:'other'}},
    {result:{...original.result,pr_url:pr.url+'1'}}, {result:{...original.result,evidence:[]}},
    {result:{...original.result,ship_candidate:{}}}]) {
    await expect(verify({...original,...patch})).rejects.toMatchObject({code:'DIRECTOR_REQUEST_MISMATCH'});
  }
  expect(probe).toHaveBeenCalledOnce();
});
