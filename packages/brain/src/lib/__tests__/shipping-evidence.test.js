import {frozenShippingTask} from "../../routes/__tests__/helpers/coding-pathway-receipt.js";
import {checkCodingDelivery} from "../coding-delivery-readback.js";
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
  await expect(verifyTaskCompletionPr(task, {}, {readPr,verifyDirector:async()=>null,verifyDelivery:async()=>true})).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
  expect(readShippingEvidence(task)).toEqual({verifier:'independent',head_sha:head,base,pending_criteria:[]});
  await expect(verifyTaskCompletionPr(task, {result:{ship_terminal}}, {readPr,verifyDirector:async()=>null,verifyDelivery:async()=>true})).resolves.toMatchObject({headSha:head});
  await expect(verifyTaskCompletionPr(task, {result:{ship_terminal}}, {readPr,verifyDirector:async()=>null,verifyDelivery:async()=>false})).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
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
  const check=()=>verifyTaskCompletionPr(copy,{result:{ship_terminal}},{readPr,verifyDirector:async()=>null,verifyDelivery:async()=>true});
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

const link={criterion:'候选实测',original_sha256:'1'.repeat(64),report_sha256:digest,
  verifier:'independent',head_sha:head,base_sha:'7'.repeat(40)};

function frozenTask() {
  const copy=structuredClone(task);
  copy.executor_kind='headed-session';
  Object.assign(copy.payload,{headed_manual:'true',routing_receipt_id:'d14794ca-56c3-4f62-abcf-bc54287d235a'});
  copy.result.coding_pathway_selection.acceptance.push('交付核对');
  const c=copy.result.ship_candidate;
  c.evidence[0].base_sha=link.base_sha;
  c.dod_evidence={'候选实测':link.original_sha256,'交付核对':'2'.repeat(64)};
  for (const sha256 of Object.values(c.dod_evidence)) {
    c.evidence.push({path:'/tmp/'+sha256,command:'node --test',result:'通过',sha256});
  }
  return copy;
}

it('原单只追加复验关联后按报告基线验收，仍须核实交付',async()=>{
  const copy=frozenTask();
  const prior=copy.result.ship_candidate;
  const check=delivered=>verifyTaskCompletionPr(copy,{result:{ship_terminal}},{readPr,verifyDirector:async()=>null,verifyDelivery:async()=>delivered});
  await expect(check(true)).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
  const patch={ship_candidate:{...prior,dod_report_link:link}};
  expect(codingPathwayMutationError(copy,patch)).toBeNull();
  copy.result.ship_candidate=patch.ship_candidate;
  expect(readShippingEvidence(copy)).toEqual({verifier:'independent',head_sha:head,base:link.base_sha,pending_criteria:[]});
  await expect(check(true)).resolves.toMatchObject({headSha:head});
  await expect(check(false)).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
  expect(codingPathwayMutationError(copy,patch)).toBeNull();
  expect(codingPathwayMutationError(copy,{ship_candidate:prior})).not.toBeNull();
  const other={...link,criterion:'交付核对',original_sha256:prior.dod_evidence['交付核对']};
  expect(codingPathwayMutationError(copy,{ship_candidate:{...prior,dod_report_link:other}})).not.toBeNull();
});

it.each([{criterion:'交付核对'},{criterion:'自填项'},{original_sha256:digest},{report_sha256:link.original_sha256},
  {verifier:'另一验证者'},{head_sha:base},{base_sha:base}])('追加与读回均拒绝错配的复验关联 %j',change=>{
  const copy=frozenTask();
  const ship_candidate={...copy.result.ship_candidate,dod_report_link:{...link,...change}};
  expect(codingPathwayMutationError(copy,{ship_candidate})).not.toBeNull();
  copy.result.ship_candidate=ship_candidate;
  expect(readShippingEvidence(copy)).toBeNull();
});

it('不能在追加关联时一并提交新报告、重绑旧证据或改变原候选',()=>{
  const copy=frozenTask();
  const prior=copy.result.ship_candidate;
  const ship_candidate={...prior,dod_report_link:link};
  for (const change of [{task_id:'other'},{actor:'other'},{head_sha:base},
    {dod_evidence:{...prior.dod_evidence,'交付核对':digest}},{evidence:prior.evidence.slice(0,-1)}]) {
    expect(codingPathwayMutationError(copy,{ship_candidate:{...ship_candidate,...change}})).not.toBeNull();
  }
  prior.evidence=prior.evidence.slice(1);
  expect(codingPathwayMutationError(copy,{ship_candidate})).not.toBeNull();
});

it.each([
  ['非有头执行',t=>t.executor_kind='dispatcher'],
  ['执行者变更',t=>t.claimed_by='other'],
  ['路由缺失',t=>delete t.payload.routing_receipt_id],
  ['验收缺项',t=>delete t.result.ship_candidate.dod_evidence['交付核对']],
  ['独立报告失败',t=>t.result.ship_candidate.evidence[0].result='FAIL'],
  ['原始日志失败',t=>t.result.ship_candidate.evidence[2].result='FAIL'],
  ['独立报告不唯一',t=>t.result.ship_candidate.evidence.push({...candidate.evidence[0],base_sha:base})],
])('拒绝为以下原单追加关联：%s',(_,change)=>{
  const copy=frozenTask();
  change(copy);
  const ship_candidate={...copy.result.ship_candidate,dod_report_link:link};
  expect(codingPathwayMutationError(copy,{ship_candidate})).not.toBeNull();
  copy.result.ship_candidate=ship_candidate;
  expect(readShippingEvidence(copy)).toBeNull();
});

it('跨仓冻结报告同时允许直接与追加关联，仍核对真实合并父提交和原候选',async()=>{
  const {task, links, candidate} = frozenShippingTask('task');
  expect(readShippingEvidence(task)).toBeNull();
  candidate.dod_report_links = links;
  expect(readShippingEvidence(task)).toMatchObject({base, head_sha:head, pending_criteria:[]});
  const pr = {...await readPr(), url:candidate.pr_url, baseRefName:'main', headRefName:'cp-test', isCrossRepository:false};
  const verify = parent => checkCodingDelivery(task, pr, async args => {
    if (args[0] === 'pr') return [{bucket:'pass'}];
    if (args[1].includes('/compare/')) return {status:'ahead',ancestor:pr.mergeCommit.oid};
    return {base:parent};
  });
  await expect(verify(base)).resolves.toBe(true);
  await expect(verify('f'.repeat(40))).resolves.toBe('pr_identity_mismatch');
});

it.each([
  ['丢失主张身份',t=>t.claimed_by='else'],
  ['丢失路由',t=>delete t.payload.routing_receipt_id],
  ['非原有头任务',t=>t.executor_kind='external-worker'],
  ['复验基线分叉',(_t,c)=>c.evidence.at(-1).base_sha='7'.repeat(40)],
  ['独立报告悬空',(_t,c)=>c.evidence.push({...c.evidence[2],sha256:'9'.repeat(64)})],
  ['报告失败',(_t,c)=>c.evidence[2].result='FAIL'],
  ['验收缺项',(_t,c)=>delete c.dod_evidence['合并后站点验收']],
  ['重复关联',(_t,c)=>c.dod_report_links.push(c.dod_report_links[0])],
  ['未知字段',(_t,c)=>c.dod_report_links[0].extra=true],
  ...Object.keys(link).map(key=>[key,(_t,c)=>c.dod_report_links[0][key]='0'.repeat(link[key].length)]),
])('跨仓关联不能写入或读回：%s',(_,alter)=>{
  const {task, links, candidate} = frozenShippingTask('task');
  const ship_candidate = {...candidate, dod_report_links:links};
  alter(task,ship_candidate);
  expect(codingPathwayMutationError(task,{ship_candidate})).toMatchObject({code:'SHIP_EVIDENCE_IMMUTABLE'});
  task.result.ship_candidate = ship_candidate;
  expect(readShippingEvidence(task)).toBeNull();
});

function prOnlyTask() {
  const copy = structuredClone(task);
  copy.executor_kind = 'headed-session';
  Object.assign(copy.payload, {
    headed_manual:'true', routing_receipt_id:'12345678-1111-1111-1111-111111111111', delivery_scope:'pr_only',
  });
  return copy;
}

const openPr = {url:pr_url, state:'OPEN', baseRefName:'main', headRefName:'cp-test', isCrossRepository:false,
  headRefOid:head, baseRefOid:base, autoMergeRequest:null, reviewDecision:'', mergeStateStatus:'CLEAN',
  isDraft:false, mergeable:'MERGEABLE', mergedAt:null, mergeCommit:null};
const ready = (copy, pr = openPr, checks = [{ bucket:'pass' }], request = {}) =>
  verifyTaskCompletionPr(copy, request, { readPr:async()=>pr, readChecks:async()=>checks });

it('原单仅要求可合并 PR，受保护候选在 GitHub 仍开放时结单且不产生合并事实', async()=>{
  const copy = prOnlyTask();
  const {stageResult, mergedAt} = await ready(copy);
  expect(mergedAt).toBeUndefined();
  expect(stageResult.ship_terminal).toMatchObject({pr_state:'OPEN',head_sha:head,base_sha:base,pending_criteria:[]});
  expect(stageResult.ship_terminal).not.toHaveProperty('merge_sha');
  expect(codingPathwayMutationError(copy,stageResult)).not.toBeNull();
  await expect(ready(copy,openPr,undefined,{result:stageResult})).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
  Object.assign(copy,{status:'completed',claimed_by:null});
  Object.assign(copy.result,stageResult);
  expect(codingPathwayReadbackTerminalStatus(copy,copy.id)).toBe('completed');
  for (const override of [{base_sha:head},{head_sha:base},{task_id:'other'},{merge_sha:base},{pending_criteria:['x']}]) {
    copy.result.ship_terminal = {...stageResult.ship_terminal,...override};
    expect(codingPathwayReadbackTerminalStatus(copy,copy.id)).toBeNull();
  }
});

it.each([{state:'CLOSED'},{state:'MERGED'},{isDraft:true},{autoMergeRequest:{}},{mergeStateStatus:'BEHIND'},
  {mergeable:'UNKNOWN'},{reviewDecision:'CHANGES_REQUESTED'},{headRefOid:base},{baseRefOid:head},
  {headRefName:'cp-other'},{baseRefName:'other'},{isCrossRepository:true}])('仅交 PR 拒绝状态或身份不符 %j', async patch=>{
  await expect(ready(prOnlyTask(), {...openPr,...patch})).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
});

it('仅交 PR 不放宽验收、CI、执行者或授权范围，完成请求不能降级原单', async()=>{
  for (const checks of [[],[{bucket:'skipping'}],[{bucket:'pass'},{bucket:'pending'}],[{bucket:'fail'}]]) {
    await expect(ready(prOnlyTask(),openPr,checks)).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
  }
  for (const change of [
    x=>{x.result.ship_candidate.dod_evidence={};}, x=>{x.result.ship_candidate.evidence[0].verifier='owner';},
    x=>{x.executor_kind='external-worker';}, x=>{x.payload.director_request=true;},
    x=>{x.task_type='codex_dev';}, x=>{x.claimed_by='other';}, x=>{x.payload.current_run_id='managed';},
    x=>{x.result.ship_candidate.branch='cp-other';}, x=>{delete x.payload.routing_receipt_id;},
  ]) {
    const copy=prOnlyTask();
    change(copy);
    await expect(ready(copy)).rejects.toThrow();
  }
  await expect(ready(task,openPr,undefined,{payload:{delivery_scope:'pr_only'}})).rejects.toMatchObject({code:'PR_NOT_MERGED'});
});

it('检查过程中提交、基线或合并预约发生变化，不能写入旧回执',async()=>{
  for (const drift of [{headRefOid:base}, {baseRefOid:head}, {autoMergeRequest:{}}]) {
    let checked = false;
    const readPr = async () => checked ? {...openPr,...drift} : openPr;
    const readChecks = async () => { checked = true; return [{bucket:'pass'}]; };
    await expect(verifyTaskCompletionPr(prOnlyTask(),{}, {readPr,readChecks}))
      .rejects.toMatchObject({reason:'pr_evidence_pending'});
    expect(checked).toBe(true);
  }
});

it('仅交 PR 绑定原单同仓，不能借用其他组织的同名候选', async () => {
  const copy = prOnlyTask();
  copy.payload.repo = 'zenithjoy-skills';
  const check = owner => {
    const repo = owner + '/zenithjoy-skills';
    const url = 'https://github.com/' + repo + '/pull/31';
    Object.assign(copy.result.ship_candidate, {repo,pr_url:url});
    return ready(copy, {...openPr,url});
  };
  await expect(check('perfectuser21')).resolves.toMatchObject({stageResult:{ship_terminal:{pr_state:'OPEN'}}});
  await expect(check('other')).rejects.toThrow();
});
