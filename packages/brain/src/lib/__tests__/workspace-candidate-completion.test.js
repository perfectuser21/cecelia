import {generateKeyPairSync, randomUUID, sign} from 'node:crypto';
import {afterEach, expect, it, vi} from 'vitest';
import {codingStageReceipt} from '../../routes/__tests__/helpers/coding-pathway-receipt.js';
import {verifyTaskCompletionPr} from '../task-completion-pr.js';

const receipt = '本次合并后由主线正式发布流程生成的同版本候选安装回执可读回，版本与本次发布一致。';
const repo = 'perfectuser21/zenithjoy-workspace';
const merge = 'c'.repeat(40);
const owner = 'headed:developer';
afterEach(() => vi.unstubAllEnvs());

function setup(criterion = receipt, mixed = false) {
  const id = randomUUID(), result = codingStageReceipt(id);
  const task = {id, task_type:'dev', executor_kind:'headed-session', claimed_by:owner, status:'blocked',
    payload:{repo:'zenithjoy-workspace', branch:'cp-test', work_kind:'coding_mutation', base_sha:'f'.repeat(40)}, result};
  const {coding_pathway_selection: selection, coding_pathway_stage_verification: stage, ship_candidate: candidate} = result;
  const pr = candidate.pr_number, head = candidate.head_sha, base = 'b'.repeat(40);
  const url = 'https://github.com/' + repo + '/pull/' + pr;
  candidate.repo = repo;
  stage.pr_url = candidate.pr_url = url;
  selection.acceptance = [selection.acceptance[0], criterion];
  stage.pending_criteria = [criterion];
  const post = {criterion, ref:'/tmp/audit.json', sha256:'3'.repeat(64)};
  candidate.evidence.push({path:post.ref, sha256:post.sha256});
  result.coding_pathway_verification = {task_id:id, actor:owner, source_revision:selection.source_revision,
    playbook:selection.playbook, verdict:'pass', head_sha:head, pr_url:url, evidence:[...stage.evidence,post]};
  const digest = 'd'.repeat(64), output = {sha256:digest, observation:'已实跑'};
  const run = verdict => ({thread_id:randomUUID(), events_sha256:digest, verdict});
  const payload = {schema_version:'poteto-independent-e2e/v1', task_id:id, repo, pr, base, head,
    development_actor:owner, development_run_id:null, qa_run_id:randomUUID(), qa_actor:'independent:qa',
    playbook:selection.playbook, source_revision:selection.source_revision, verdict:'PASS+NOTES', notes:'限候选',
    codex:{base:run('FAIL'), head:run('PASS+NOTES')}, stage_approval_sha256:digest,
    evidence:[{criterion:selection.acceptance[0], input_sha256:digest, base:output, head:output},
      {criterion, pending:'after_merge', stage_approval_sha256:digest}]};
  if (mixed) {
    const sample = {...output,case_id:'check-main',case_pin:{kind:'sha256',value:digest}};
    Object.assign(payload.evidence[1],{mixed_plan:{criterion,before:criterion.replace('主线读回',''),after:'主线读回'},
      input_sha256:digest,base:sample,head:sample});
  }
  const keys = generateKeyPairSync('ed25519');
  vi.stubEnv('POTETO_INDEPENDENT_E2E_PUBLIC_KEY',keys.publicKey.export({format:'pem',type:'spki'}));
  const body = Buffer.from(JSON.stringify(payload)), signature = sign(null,body,keys.privateKey).toString('base64url');
  result.independent_e2e = {body:body.toString('base64url'),signature};
  result.qa_stage_seal = {task_id:id, repo, pr, pr_url:url, base, head, signature,
    approval_sha256:digest, approved_criteria:[criterion]};
  const pull = {url, state:'MERGED', headRefOid:head, headRefName:task.payload.branch, baseRefName:'main',
    isCrossRepository:false, mergeCommit:{oid:merge}, mergedAt:'2026-12-01T01:00:00Z'};
  const observations = {pilot:101, run:201, attempt:1, hosts:['mmv','xian-m4'].map(target => ({
    target, release_id:randomUUID(), observation_id:randomUUID(), manifest_sha256:digest,
    observed_at:'2026-12-01T01:10:00.000Z'}))};
  const workspace = {db:{}, readObservations:vi.fn(async()=>observations),
    verifyWorkflow:vi.fn(async()=>({pilot_run_id:101,run_id:201,attempt:1}))};
  const readStageDeployment = vi.fn();
  const check = request => verifyTaskCompletionPr(task, request, {readPr:async()=>pull, workspace, readStageDeployment});
  return {task,check,pull,result,workspace,readStageDeployment,observations};
}

it('按原签署基线核验 Workspace 候选安装，保留签章与两机读回，不能视为生产晋级', async () => {
  const {check, workspace, observations, readStageDeployment, result} = setup();
  const verified = await check();
  expect(verified.stageResult.qa_stage_seal).toEqual({...result.qa_stage_seal, deployment:verified.stageDeployment});
  expect(verified.stageDeployment).toMatchObject({merge_sha:merge, environment:'staging:'+merge,
    workflow:{run_id:201, attempt:1, pilot_run_id:101}, hosts:observations.hosts, business_runtime_status:'not_evaluated'});
  expect(workspace.verifyWorkflow).toHaveBeenCalledWith(expect.objectContaining({sealedBase:'b'.repeat(40)}), observations);
  expect(readStageDeployment).not.toHaveBeenCalled();
});
for(const [name, change] of [
  ['独立证据被改', x=>{x.result.independent_e2e.body+='x';}],
  ['批准摘要被改', x=>{x.result.qa_stage_seal.approval_sha256='e'.repeat(64);}],
  ['签名基线错位', x=>{x.result.qa_stage_seal.base=x.task.payload.base_sha;}],
  ['缺完整验收', x=>{delete x.result.coding_pathway_verification;}],
  ['完整验收缺少后置凭证', x=>{x.result.coding_pathway_verification.evidence.pop();}],
  ['原拒绝', x=>{x.result.coding_pathway_verification.verdict='fail';}],
  ['提交错位', x=>{x.pull.headRefOid='f'.repeat(40);}],
  ['旧任务回执被搬用', x=>{x.task.id=randomUUID();}],
  ['伪造分支', x=>{x.pull.headRefName='cp-other';}],
  ['签章被移除', x=>{delete x.result.qa_stage_seal;}],
  ['签章已保留但执行者改变', x=>{x.task.claimed_by='other';}],
  ['错仓', x=>{x.task.payload.repo='cecelia';}],
  ['先前阶段证据不全', x=>{x.result.coding_pathway_stage_verification.evidence=[];}],
]) it(name+'不能结单', async()=>{
  const x=setup(); change(x);
  await expect(x.check()).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
  expect(x.workspace.readObservations).not.toHaveBeenCalled();
});
for(const criterion of ['真实设备业务通过',receipt+'并要求真实用户回执']) it('拒绝借候选安装核销'+criterion, async()=>{
  const x=setup(criterion);
  await expect(x.check()).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
  expect(x.workspace.readObservations).not.toHaveBeenCalled();
});
for (const key of ['readObservations','verifyWorkflow']) it('不能自报替代不可用的 '+key, async()=>{
  const x=setup();
  x.workspace[key].mockRejectedValueOnce(Error('unavailable'));
  await expect(x.check({result:{deployment:x.observations},workspace:x.workspace})).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
});

it.each(['coding_pathway_qa_failure','workspace_protected_delivery_failure'])('原有拒绝 %s 不被成功回执冲掉', async key=>{
  const x=setup();
  const failure={head:x.result.ship_candidate.head_sha,code:'rejected'};
  x.result[key]=failure;
  await expect(x.check()).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
  expect(x.result[key]).toEqual(failure);
  expect(x.workspace.readObservations).not.toHaveBeenCalled();
});

it('GitHub 核验期间最新观测换批不能沿用上一次成功', async()=>{
  const x=setup();
  x.workspace.readObservations.mockResolvedValueOnce(x.observations).mockResolvedValueOnce({...x.observations,attempt:2});
  await expect(x.check()).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
});

it.each(['missing','wrong'])('验签公钥 %s 时拒绝，不得使用请求传入的公钥', async fault=>{
  const x=setup();
  const captured=process.env.POTETO_INDEPENDENT_E2E_PUBLIC_KEY;
  const other=generateKeyPairSync('ed25519').publicKey.export({format:'pem',type:'spki'});
  vi.stubEnv('POTETO_INDEPENDENT_E2E_PUBLIC_KEY',fault==='missing'?undefined:other);
  await expect(x.check({publicKey:captured,result:{independent_e2e:x.result.independent_e2e}}))
    .rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
  expect(x.workspace.readObservations).not.toHaveBeenCalled();
});

const mixedCriterion='实际验收，主线读回。不外发。';
function mainCheck(){
  const x=setup(mixedCriterion,true);
  const {head,base,pr}=x.result.qa_stage_seal;
  const tree={sha:'7'.repeat(40)};
  x.workspace.getMain=vi.fn(async path=>({
    ['pulls/'+pr]:{base:{ref:'main',repo:{full_name:repo},sha:base},number:pr,head:{sha:head},
      merged:true,state:'closed',merge_commit_sha:merge},
    ['commits/'+merge]:{sha:merge,commit:{tree},parents:[{sha:base}]},
    ['commits/'+head]:{sha:head,commit:{tree}},
    ['compare/'+merge+'...main']:{status:'ahead',merge_base_commit:{sha:merge}},
  })[path]);
  return x;
}
it('合前混合项已签署实际执行证据，合后再独立读取主线和候选树',async()=>{
  const x=mainCheck();
  const verified=await x.check();
  expect(verified.stageDeployment).toMatchObject({environment:'main',merge_sha:merge,business_runtime_status:'not_evaluated'});
  expect(x.workspace.getMain).toHaveBeenCalledTimes(4);
  expect(x.workspace.readObservations).not.toHaveBeenCalled();
});
it('主线混合项缺合前实跑凭证不能仅凭整项后置放行',async()=>{
  const x=setup(mixedCriterion);
  x.workspace.getMain=vi.fn();
  await expect(x.check()).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
  expect(x.workspace.getMain).not.toHaveBeenCalled();
});
it('主线合并哈希和任务回执不一致拒绝结单',async()=>{
  const x=mainCheck();x.pull.mergeCommit.oid='e'.repeat(40);
  await expect(x.check()).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
});
