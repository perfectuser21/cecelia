import {expect,it} from 'vitest';
import {independentBase,codingPathwayReadbackTerminalStatus,codingPathwayCompletionError,codingPathwayMutationError,readShippingEvidence} from '../coding-pathway-completion.js';
import {verifyTaskCompletionPr} from '../task-completion-pr.js';
import {currentRelease} from '../poteto-playbooks.js';

const repo='perfectuser21/cecelia', head='a'.repeat(40), base='b'.repeat(40), digest='c'.repeat(64);
const pr_url='https://github.com/'+repo+'/pull/31';
const candidate={schema_version:1, task_id:'task', stage:'candidate', actor:'owner', repo, pr_url,
  pr_number:31, head_sha:head, pr_state:'OPEN', merged:false, facts:['原单两版实测'],
  evidence:[{verifier:'independent',head_sha:head,command:'node --test',result:'PASS',path:'/tmp/test',sha256:digest}],
  dod_evidence:{'候选实测':digest}};
const task={id:'task',claimed_by:'owner',status:'in_progress',task_type:'dev',
  payload:{repo:'cecelia',work_kind:'coding_mutation',branch:'cp-test',base_sha:base},
  result:{coding_pathway_selection:{playbook:'feature',source_revision:currentRelease.revision,intent:'退役验签',
    actor:'owner',acceptance:['候选实测']},ship_candidate:candidate}};
const readPr=async()=>({url:pr_url,state:'MERGED',mergedAt:'2026-12-23T00:00:00Z',headRefOid:head,mergeCommit:{oid:'d'.repeat(40)}});
const ship_terminal={schema_version:1,task_id:task.id,actor:candidate.actor,repo,pr_number:31,pr_url,
  head_sha:head,pr_state:'MERGED',merge_sha:'d'.repeat(40),pending_criteria:[]};
it('中央技能候选仅凭原始证据与真实合并核验完成，不要求派生回执',async()=>{
  expect(codingPathwayCompletionError(task,'completed')).not.toBeNull();
  expect(codingPathwayCompletionError(task,'completed',{terminal:ship_terminal})).toBeNull();
  await expect(verifyTaskCompletionPr(task, {}, {readPr,verifyDelivery:async()=>true})).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
  expect(readShippingEvidence(task)).toEqual({verifier:'independent',head_sha:head,base,pending_criteria:[]});
  await expect(verifyTaskCompletionPr(task, {result:{ship_terminal}}, {readPr,verifyDelivery:async()=>true})).resolves.toMatchObject({headSha:head});
  await expect(verifyTaskCompletionPr(task, {result:{ship_terminal}}, {readPr,verifyDelivery:async()=>false})).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
});
it.each([{verifier:' owner '},{result:'FAIL'},{head_sha:base},{path:'https://example.org/test'}])('拒绝错误验证 %j',patch=>{
  const copy=structuredClone(task);
  Object.assign(copy.result.ship_candidate.evidence[0],patch);
  expect(readShippingEvidence(copy)).toBeNull();
  expect(codingPathwayCompletionError(copy,'completed')).not.toBeNull();
});
it('判据缺证可补交，但不能提前结单或擦除独立失败',()=>{
  const copy=structuredClone(task);
  copy.result.ship_candidate.dod_evidence={};
  expect(readShippingEvidence(copy).pending_criteria).toEqual(['候选实测']);
  expect(codingPathwayCompletionError(copy,'completed')).not.toBeNull();
  expect(codingPathwayMutationError(copy,{ship_candidate:candidate})).toBeNull();
  copy.result.ship_candidate.evidence[0].result='FAIL';
  expect(codingPathwayMutationError(copy,{ship_candidate:candidate})).not.toBeNull();
});

it('完成读回只接受原候选已合并且全部验收完毕的看护终态',()=>{
  const completed={...structuredClone(task),status:'completed',claimed_by:null};
  expect(codingPathwayReadbackTerminalStatus(completed,task.id)).toBeNull();
  const terminal={schema_version:1,task_id:task.id,actor:candidate.actor,repo,pr_number:31,pr_url,
    head_sha:head,pr_state:'MERGED',merge_sha:'d'.repeat(40),pending_criteria:[]};
  completed.result.ship_terminal=terminal;
  expect(codingPathwayReadbackTerminalStatus(completed,task.id)).toBe('completed');
  for(const patch of [{head_sha:base},{pr_state:'OPEN'},{pending_criteria:['候选实测']}]){
    completed.result.ship_terminal={...terminal,...patch};
    expect(codingPathwayReadbackTerminalStatus(completed,task.id)).toBeNull();
  }
});

it('中央技能补登后历史阶段留作审计，历史拒绝字段仍阻止完成',async()=>{
  const copy=structuredClone(task);
  copy.result.qa_stage_seal={task_id:task.id,head,base};
  const check=()=>verifyTaskCompletionPr(copy,{result:{ship_terminal}},{readPr,verifyDelivery:async()=>true});
  await expect(check()).resolves.toMatchObject({headSha:head});
  copy.result.coding_pathway_qa_failure=null;
  await expect(check()).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
});

it('旧提交未生成验收用例时只保留历史，当前提交和归属不明的拒绝仍然有效', () => {
  const copy=structuredClone(task);
  const old={repo,pr:31,head:'e'.repeat(40),exit_code:78,code:'CODING_MERGE_INDEPENDENT_CASE_MISSING'};
  copy.result.coding_pathway_qa_failure=old;
  expect(readShippingEvidence(copy)?.pending_criteria).toEqual([]);
  expect(copy.result.coding_pathway_qa_failure).toEqual(old);
  for (const patch of [{head},{pr:32},{repo:'x/y'},{head:'?'},{code:'FAILED'},{exit_code:1}]) {
    copy.result.coding_pathway_qa_failure={...old,...patch};
    expect(readShippingEvidence(copy)).toBeNull();
  }
});

it('主线前移后以同一提交的独立复验基线核对合并父提交，原单基线不变', () => {
  const copy=structuredClone(task);
  const current='7'.repeat(40);
  const proof=copy.result.ship_candidate.evidence[0];
  proof.base_sha=current;
  expect(readShippingEvidence(copy)?.base).toBe(current);
  expect(independentBase(copy)).toBe(current);
  expect(copy.payload.base_sha).toBe(base);
  for (const bad of [head,'bad',null]) {
    proof.base_sha=bad;
    expect(readShippingEvidence(copy)).toBeNull();
  }
});
