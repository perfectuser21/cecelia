import { afterEach, expect, it, vi } from 'vitest';
import { directory } from './directory.js';
import { assertRegisteredCodingRoute, hasRegisteredGrants, readRegisteredBase, registeredPhysicalRepo } from './registered-coding-repository.js';
import { routeWork } from '../work-router.js';

const repo = 'some-owner/skills';
const base = '3'.repeat(40);
const fact = {repo:'skills',adapter_config:{source_repo:repo}};
const grants = ['managed-coding-registered','managed-coding-registered-qa'].map(profile_id => ({
  state:'active', profile_id, surface:'harness', provider:'codex', account_id:'team6', repo_scope:[repo],
}));
const snapshot = list => ({version:'test', expiresAt: Date.now()+30_000, nodes:[
  {canonical_id:'us-mac-m4', state:'active', machine_status:'active', endpoints:{worker:'http://localhost:9999/'}, grants:list},
]});
afterEach(() => vi.unstubAllEnvs());

it('只有物理登记和同一节点两份单仓有效授权齐全，普通路由才能选择无头', () => {
  const request = {source:'api', source_id:'registered', title:'fix bug', mutation_intent:'write',
    declared_change_kind:'bugfix', repo_hint:'skills', branch:'cp-fix', base_sha:base};
  const route = () => {
    const physical = registeredPhysicalRepo(fact);
    return routeWork(request,[{repo:fact.repo, ...(physical && {managed_coding_repo:physical})}]);
  };
  directory.withSnapshot(snapshot(grants),() => {
    expect(route().canonical_task_type).toBe('codex_dev');
    expect(registeredPhysicalRepo({...fact,repo:'mirror'})).toBeNull();
    expect(hasRegisteredGrants('other/skills')).toBe(false);
  });
  for (const invalid of [[], grants.slice(0,1), grants.map(g=>({...g,account_id:'team1'})),
    grants.map(g=>({...g,repo_scope:[repo,'other/skills']})), grants.map(g=>({...g,state:'revoked'})),
    grants.map(g=>({...g,expires_at:'2000-01-01'})), grants.map(g=>({...g,evidence_task_id:'another-task'}))]) {
    directory.withSnapshot(snapshot(invalid),() => expect(route).toThrow('agent_repo_unsupported'));
  }
});

it('冻结 GitHub 当前默认分支和提交，拒绝错仓、重定向和错误分支引用', async () => {
  vi.stubEnv('GITHUB_TOKEN','test-only');
  const response = data => Response.json(data);
  const meta = {full_name:repo,default_branch:'release/live'};
  const ref = {ref:'refs/heads/release/live',object:{type:'commit',sha:base}};
  const read = vi.fn().mockResolvedValueOnce(response(meta)).mockResolvedValueOnce(response(ref));
  await expect(readRegisteredBase(repo,read)).resolves.toEqual({base_repo:repo,base_ref:ref.ref,base_sha:base});
  expect(read.mock.calls.map(([url])=>url)).toEqual([`https://api.github.com/repos/${repo}`,`https://api.github.com/repos/${repo}/git/ref/heads/release/live`]);
  expect(read.mock.calls[0][1].redirect).toBe('error');
  for(const [metadata,reference] of [[{...meta,full_name:'wrong/skills'},ref],[{...meta,default_branch:'../other'},ref],
    [meta,{...ref,ref:'refs/heads/main'}],[meta,{...ref,object:{type:'tag',sha:base}}]]) {
    const read = vi.fn().mockResolvedValueOnce(response(metadata)).mockResolvedValueOnce(response(reference));
    await expect(readRegisteredBase(repo,read)).rejects.toThrow('routing_evidence_invalid');
  }
});

it('受管原单必须读回本仓最新、未被替换的路由和物理登记', async () => {
  const payload = {registered_coding:true,work_kind:'coding_mutation',change_kind:'bugfix',repo:'skills',base_repo:repo,base_ref:'refs/heads/release/live',
    routing_receipt_id:'r',branch:'cp-route',base_sha:base};
  const task = {id:'t',task_type:'codex_dev',status:'in_progress',payload};
  const route = {id:'r',task_id:'t',repo:'skills',work_kind:'coding_mutation',canonical_task_type:'codex_dev',
    pipeline:'agent_development',orchestrator:'codex-bridge',change_kind:'bugfix',impact_contract_required:false,
    map_scope_validation_version:'active-business-node-v1', router_version:'work-router-v1', evidence:{
      registered_coding:true,base_repo:repo,base_ref:payload.base_ref,base_sha:base,branch:payload.branch}};
  const db = (receipt, mapping) => ({query:vi.fn().mockResolvedValueOnce({rows:[receipt]}).mockResolvedValueOnce({rows:mapping})});
  await expect(assertRegisteredCodingRoute(db(route,[fact]),task,repo)).resolves.toEqual(route);
  await expect(assertRegisteredCodingRoute(db(route,[]),task,repo)).rejects.toThrow('registered_coding_identity_mismatch');
  for (const difference of [{base_ref:'refs/heads/main'}, {base_repo:'other/skills'}, {branch:'cp-other'},{base_sha:'0'.repeat(40)}]) {
    await expect(assertRegisteredCodingRoute(db({...route,evidence:{...route.evidence,...difference}},[fact]),task,repo)).rejects.toThrow();
  }
  await expect(assertRegisteredCodingRoute(db({...route,superseded:true},[fact]),task,repo)).rejects.toThrow('route_violation');
});

it('定时器只为本仓当前冻结候选自动启动一次独立 QA，开发者不能伪造签发回执', async () => {
  const {createRegisteredCodingQaJob} = await import('../lib/registered-coding-qa.js');
  const {managedCiRecoveryMutationError, codingPathwayMutationError} = await import('../lib/coding-pathway-completion.js');
  const {codingStageReceipt} = await import('../routes/__tests__/helpers/coding-pathway-receipt.js');
  const id='26cb14ce-67af-4212-ba66-d57feeca7409';
  const result=codingStageReceipt(id), actor=result.ship_candidate.actor;
  const url=`https://github.com/${repo}/pull/41`;
  Object.assign(result.ship_candidate,{repo,pr_url:url});
  Object.assign(result.coding_pathway_stage_verification,{pr_url:url});
  for(const proof of [result.coding_pathway_selection,result.coding_pathway_stage_verification]) {
    proof.source_revision='2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
  }
  const task={id,task_type:'codex_dev',status:'in_progress',claimed_by:actor,result,
    payload:{work_kind:'coding_mutation',base_sha:base,registered_coding:true,base_repo:repo,base_ref:'refs/heads/release/live'}};
  const pool={query:vi.fn(async()=>({rows:[task]}))};
  const dispatch=vi.fn(async ({action})=>({status:action==='inspect'?'not_found':'accepted'}));
  const verifyCandidate=vi.fn(async()=>true);
  const job=createRegisteredCodingQaJob({isolated:()=>false,dispatch,verifyCandidate});
  await directory.withSnapshot(snapshot(grants),async()=> {
    await expect(job(pool)).resolves.toMatchObject({started:1,unavailable:0});
    expect(dispatch.mock.calls.map(([input])=>input.action)).toEqual(['inspect','start']);
    dispatch.mockClear().mockResolvedValue({status:'running'});
    await expect(job(pool)).resolves.toMatchObject({started:0});
    expect(dispatch.mock.calls.map(([input])=>input.action)).toEqual(['inspect']);
    verifyCandidate.mockResolvedValue(false);
    dispatch.mockClear();
    await expect(job(pool)).resolves.toMatchObject({started:0});
    expect(dispatch).not.toHaveBeenCalled();
  });
  await directory.withSnapshot(snapshot([]),async()=> expect(await job(pool)).toEqual({started:0}));
  expect(managedCiRecoveryMutationError({registered_coding_qa_verified:{}})?.code).toBe('REGISTERED_CODING_QA_RESERVED');
  expect(codingPathwayMutationError(task,{independent_e2e:{}})?.code).toBe('REGISTERED_CODING_QA_RESERVED');
});
