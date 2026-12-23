import { afterEach, expect, it, vi } from 'vitest';
import { directory } from './directory.js';
import { assertRegisteredCodingRoute, hasRegisteredGrants, readRegisteredBase, registeredPhysicalRepo } from './registered-coding-repository.js';
import { routeWork } from '../work-router.js';

const repo = 'some-owner/skills';
const base = '3'.repeat(40);
const fact = {repo:'skills',adapter_config:{source_repo:repo}};
const grants = ['managed-coding-registered'].map(profile_id => ({
  state:'active', profile_id, surface:'harness', provider:'codex', account_id:'team6', repo_scope:[repo],
}));
const snapshot = list => ({version:'test', expiresAt: Date.now()+30_000, nodes:[
  {canonical_id:'us-mac-m4', state:'active', machine_status:'active', endpoints:{worker:'http://localhost:9999/'}, grants:list},
]});
afterEach(() => vi.unstubAllEnvs());

it('只有物理登记和同一节点单仓有效开发授权齐全，普通路由才能选择无头', () => {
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
  for (const invalid of [[], grants.map(g=>({...g,profile_id:'managed-coding-registered-qa'})), grants.map(g=>({...g,account_id:'team1'})),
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

it('停用旧作者专用身份，不能伪装普通子任务', () => {
  const input={source:'child',source_id:'legacy',title:'旧任务',mutation_intent:'read_only',requested_task_type:'codex_test_gen'};
  expect(routeWork(input).canonical_task_type).toBe('codex_test_gen');
  for (const request of [{...input,source_id:'poteto-qa-case-author:stale'},{...input,metadata:{registered_qa_author:{}}}]) {
    expect(() => routeWork(request)).toThrow('task_type_retired');
  }
});
