import { expect, it } from 'vitest';
import * as pathway from '../coding-pathway-completion.js';
import { currentRelease } from '../poteto-playbooks.js';

const head = 'a'.repeat(40), base = 'b'.repeat(40), actor = 'owner';
function ordinary(repo = 'cecelia') {
  const pr_url = `https://github.com/perfectuser21/${repo}/pull/31`;
  return {
    id:'task', task_type:'dev', status:'in_progress', executor_kind:'headed-session', claimed_by:actor, pr_url,
    payload:{repo, work_kind:'coding_mutation', branch:'cp-test', base_sha:base, headed_manual:'true',
      routing_receipt_id:'0112ba82-8395-47be-9b4e-8931e57cf7ec'},
    result:{actor, pr_url, head_sha:head, facts:['两版运行结果已在 PR 留痕'], evidence:[
      {verifier:'reviewer', head_sha:head, base_sha:base, result:'PASS+NOTES', command:'node --test', path:pr_url+'#issuecomment-123'},
    ]},
  };
}

it.each(['cecelia','zenithjoy-workspace','zenithjoy-skills'])('%s 有头开发原单直接引用独立验证，不要求本地报告和逐项绑定', repo=>{
  const task = ordinary(repo);
  delete task.pr_url;
  expect(pathway.codingPathwayCompletionError(task,'completed')).toBeNull();
  expect(pathway.readNativeDelivery(task)).toMatchObject({actor,head_sha:head,base,pr_url:task.result.pr_url,verifier:'reviewer'});
  expect(pathway.codingPathwayCompletionError(task,'completed_no_pr')).not.toBeNull();
});

it('已有选择仍绑定原执行者，完成请求不能替换先前登记的证据', ()=>{
  const task = ordinary();
  task.result.coding_pathway_selection = {playbook:'feature',source_revision:currentRelease.revision,
    intent:'原生交付',actor,acceptance:['按实际运行结果核验']};
  expect(pathway.codingPathwayCompletionError(task,'completed')).toBeNull();
  for (const patch of [{head_sha:base},{actor:'other'},{facts:[]},{evidence:[]}])
    expect(pathway.codingPathwayMutationError(task,patch,'completed')).not.toBeNull();
  expect(pathway.codingPathwayMutationError(task,{handoff:{done:['已核验']}},'completed')).toBeNull();
  task.result.coding_pathway_selection.actor = 'other';
  expect(pathway.codingPathwayCompletionError(task,'completed')).not.toBeNull();
});

it('有头交付不替代已登记候选、受管运行、失败结论或其他 PR 的验证', ()=>{
  for (const change of [
    t=>t.status='blocked', t=>t.result.ship_candidate={}, t=>t.payload.current_run_id='run', t=>t.payload.director_request=true,
    t=>t.payload.repo='zenithjoy-toonflow', t=>t.payload.base_repo='perfectuser21/zenithjoy-skills',
    t=>t.executor_kind='external-worker', t=>t.result.actor='other', t=>t.claimed_by=null,
    t=>t.result.evidence[0].verifier=' owner ', t=>t.result.evidence[0].result='FAIL',
    t=>t.result.evidence[0].base_sha=head, t=>t.result.evidence[0].head_sha=base,
    t=>t.result.pr_url+='x', t=>t.result.facts=[], t=>t.result.evidence=[], t=>t.pr_url=ordinary('zenithjoy-skills').pr_url,
  ]) {
    const task = ordinary();
    change(task);
    expect(pathway.codingPathwayCompletionError(task,'completed'),String(change)).not.toBeNull();
  }
});

it.each(['pr_only',undefined])('已释放执行权的终态可读回，保留原单证据 %s', scope=>{
  const task = ordinary();
  task.payload.delivery_scope = scope;
  task.status = 'completed';
  task.claimed_by = null;
  expect(pathway.codingPathwayReadbackTerminalStatus(task,task.id)).toBe('completed');
  expect(pathway.codingPathwayMutationError(task,{evidence:[]})).not.toBeNull();
  task.result.evidence[0].head_sha = base;
  expect(pathway.codingPathwayReadbackTerminalStatus(task,task.id)).toBeNull();
});

it.each([
  {verdict:'FAIL'},
  {not_done:['业务尚未验收']},
  {handoff:{verdict:' failed '}},
  {handoff:{not_done:['部署后复验']}},
])('原单与交接明确未通过时保留续修，完成请求也不能夹带 %j', patch => {
  const task = ordinary();
  expect(pathway.codingPathwayMutationError(task,patch,'completed')?.code).toBe('NATIVE_DELIVERY_INCOMPLETE');
  expect(pathway.codingPathwayMutationError(task,patch)).toBeNull();
  Object.assign(task.result,patch);
  expect(pathway.codingPathwayCompletionError(task,'completed')?.code).toBe('NATIVE_DELIVERY_INCOMPLETE');
  expect(pathway.codingPathwayReadbackTerminalStatus({...task,status:'completed'},task.id)).toBeNull();
});

it('同版独验通过不能覆盖业务失败，原执行者可在同单重验并保留旧候选证据', ()=>{
  const task = ordinary();
  const failure = {...task.result.evidence[0], verifier:actor, command:'业务实跑', result:' error '};
  task.result.evidence.push(failure);
  expect(pathway.codingPathwayCompletionError(task,'completed')?.code).toBe('NATIVE_DELIVERY_INCOMPLETE');
  task.result.evidence.reverse();
  expect(pathway.codingPathwayCompletionError(task,'completed')?.code).toBe('NATIVE_DELIVERY_INCOMPLETE');
  const retry = {verdict:'PASS', not_done:[], evidence:[
    {...failure, head_sha:'c'.repeat(40)}, {...failure, base_sha:'d'.repeat(40)},
    {...failure, result:'PASS'}, task.result.evidence[1],
  ]};
  expect(pathway.codingPathwayMutationError(task,retry)).toBeNull();
  Object.assign(task.result,retry);
  expect(pathway.codingPathwayCompletionError(task,'completed')).toBeNull();
});
