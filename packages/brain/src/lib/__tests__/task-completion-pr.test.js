import {describe,it,expect,vi} from 'vitest';
import {verifyTaskCompletionPr} from '../task-completion-pr.js';

it('保留已有受信后置声明的原单，直至同一合并提交获真实发布结算', async () => {
  const repo = 'perfectuser21/cecelia', url = `https://github.com/${repo}/pull/41`;
  const head = 'a'.repeat(40), merged = 'b'.repeat(40), base = 'c'.repeat(40);
  const mergedAt = '2026-12-10T14:40:00.000Z';
  const active = { status: 'idle', git_sha: merged, settled: true, settlement: {
    git_sha: merged, version: '1.445.506', outcome: 'success',
    confirmed_at: '2026-12-10T14:45:00.000Z', business_readback: { status: 'passed' },
  } };
  const task = { id: 'stage-bound-task', task_type: 'dev', payload: { branch: 'cp-original' }, result: {
    coding_pathway_verification: { head_sha: head, pr_url: url },
    coding_pathway_selection: { acceptance: ['合前测试','生产后置核验','原有后置核验'] },
    coding_pathway_stage_verification: { pending_criteria: ['生产后置核验','原有后置核验'] },
    ship_candidate: { repo, pr_url: url, pr_number: 41, head_sha: head },
    independent_e2e: { qa_run_id: 'stage-independent-run' },
    qa_stage_seal: { task_id: 'stage-bound-task', repo, pr_url: url, pr: 41, head, base,
      approval_sha256: 'd'.repeat(64), qa_run_id: 'stage-independent-run', approved_criteria: ['生产后置核验'] },
  } };
  const verifyDirector = async () => null;
  const readPr = async () => ({ url, state: 'MERGED', mergedAt, headRefOid: head, baseRefName: 'main',
    headRefName: 'cp-original', isCrossRepository: false, mergeCommit: { oid: merged } });
  const drifted = structuredClone(task);
  drifted.result.qa_stage_seal.approved_criteria = ['合前测试'];
  await expect(verifyTaskCompletionPr(drifted,{}, {readPr,readStageDeployment: async()=>active}))
    .rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
  await expect(verifyTaskCompletionPr(task, {}, { verifyDirector, readPr,
    readStageDeployment: async () => ({ ...active, git_sha: base }) }))
    .rejects.toMatchObject({ code: 'PR_MERGE_UNVERIFIED' });
  for (const status of ['idle', 'success', 'succeeded']) {
    await expect(verifyTaskCompletionPr(task, {}, { verifyDirector, readPr, readStageDeployment: async () => ({ ...active, status }) }))
      .resolves.toMatchObject({ url, mergedAt, headSha: head });
  }
  for (const status of ['running', 'rollback', 'failed']) {
    await expect(verifyTaskCompletionPr(task, {}, { verifyDirector, readPr, readStageDeployment: async () => ({ ...active, status }) }))
      .rejects.toMatchObject({ code: 'PR_MERGE_UNVERIFIED' });
  }
  const successor = 'e'.repeat(40);
  const readStageDeployment = async () => ({ ...active, git_sha: successor,
    settlement: { ...active.settlement, git_sha: successor } });
  await expect(verifyTaskCompletionPr(task, {}, { verifyDirector, readPr, readStageDeployment,
    verifyStageSuccessor: async () => false })).rejects.toMatchObject({ code: 'PR_MERGE_UNVERIFIED' });
  const verifyStageSuccessor = vi.fn(async () => true);
  await expect(verifyTaskCompletionPr(task, {}, { verifyDirector, readPr, readStageDeployment, verifyStageSuccessor }))
    .resolves.toMatchObject({ stageDeployment: { merge_sha: merged, release_sha: successor } });
  expect(verifyStageSuccessor).toHaveBeenCalledWith(merged, successor, {
    base, mergedAt, receipt: (await readStageDeployment()).settlement,
  });
});
const url='https://github.com/owned/repo/pull/1', mergedAt='2026-11-14T00:00:00Z';
describe('完成任务的PR事实核验',()=>{
  it.each(['OPEN','CLOSED'])('首次result上报%s不能用merged自述完成',async state=>{
    const readPr=vi.fn().mockResolvedValue({url,state,mergedAt});
    await expect(verifyTaskCompletionPr({task_type:'dev'},{result:{pr_url:url,merged:true}},{readPr})).rejects.toMatchObject({code:'PR_NOT_MERGED'});
    expect(readPr).toHaveBeenCalledWith(url);
  });
  it('精确URL、MERGED状态、合并时间都存在才采信',async()=>{
    const readPr=vi.fn().mockResolvedValue({url,state:'MERGED',mergedAt});
    await expect(verifyTaskCompletionPr({task_type:'dev'},{result:{pr_url:url}},{readPr})).resolves.toEqual({url,mergedAt});
  });
  it.each([{url:'https://github.com/other/repo/pull/1',state:'MERGED',mergedAt},{url,state:'MERGED'},{url,state:'MERGED',mergedAt:'unknown'}])('身份/事实不完整%s保持未核验',async response=>{
    await expect(verifyTaskCompletionPr({task_type:'dev'},{pr_url:url},{readPr:async()=>response})).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
  });
  it('已合并但实际 HEAD 与 Poteto 验收不同，不得结单', async () => {
    const task = { task_type: 'dev', pr_url: url, pr_merged_at: mergedAt, result: {
      coding_pathway_verification: { pr_url: url, head_sha: 'a'.repeat(40) },
    } };
    const readPr = vi.fn().mockResolvedValue({ url, state: 'MERGED', mergedAt, headRefOid: 'b'.repeat(40) });
    await expect(verifyTaskCompletionPr(task, {}, { readPr })).rejects.toMatchObject({ code: 'PR_MERGE_UNVERIFIED' });
    expect(readPr).toHaveBeenCalledWith(url);
  });

  it('原单 Poteto 凭证含 PR 时必须检查实际合并 HEAD，即使调用者未传 PR', async () => {
    const head = 'a'.repeat(40);
    const task = { task_type: 'codex_dev', result: {
      coding_pathway_verification: { pr_url: url, head_sha: head },
    } };
    const readPr = vi.fn().mockResolvedValue({ url, state: 'MERGED', mergedAt, headRefOid: head });
    await expect(verifyTaskCompletionPr(task, {}, { readPr })).resolves.toEqual({ url, mergedAt, headSha: head });
    expect(readPr).toHaveBeenCalledWith(url);
  });

  it.each([null, {}, {url}, {url,state:null}, {url,state:'UNKNOWN'}, {url,state:'MERGED'}])('上游结果残缺 %j 不能认定 PR 未合并或身份冲突', async response => {
    await expect(verifyTaskCompletionPr({task_type:'dev',pr_url:url}, {}, {readPr:async()=>response}))
      .rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED',reason:'pr_upstream_unavailable'});
  });
  it('读取失败不伪装成功',async()=>{
    await expect(verifyTaskCompletionPr({task_type:'dev'},{pr_url:url},{readPr:async()=>{throw Error('network')}})).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
  });
  it('不把已有合并记录套到请求的另一条PR上',async()=>{
    const readPr=vi.fn();
    await expect(verifyTaskCompletionPr({task_type:'dev',pr_url:url,pr_merged_at:mergedAt},{pr_url:'https://github.com/owned/repo/pull/2'},{readPr})).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
    expect(readPr).not.toHaveBeenCalled();
  });
  it('相同PR的数据库合并事实无需重新访问外部服务',async()=>{
    const readPr=vi.fn();
    await expect(verifyTaskCompletionPr({task_type:'dev',pr_url:url,pr_merged_at:mergedAt},{result:{pr_url:url}},{readPr})).resolves.toEqual({url,mergedAt});
    expect(readPr).not.toHaveBeenCalled();
  });
  it('无关联PR的通用任务保留完成路径，非法URL不进入命令',async()=>{
    const readPr=vi.fn();
    await expect(verifyTaskCompletionPr({},{},{readPr})).resolves.toBeNull();
    await expect(verifyTaskCompletionPr({task_type:'dev'},{pr_url:'$(echo bad)'},{readPr})).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
    expect(readPr).not.toHaveBeenCalled();
  });
  it.each(['code_review','pr_review','research'])('%s的嵌套PR只是引用，不是交付合并门',async task_type=>{
    const readPr=vi.fn().mockResolvedValue({url,state:'OPEN',mergedAt:null});
    await expect(verifyTaskCompletionPr({task_type,payload:{pr_url:url},result:{pr_url:url}},{result:{pr_url:url}},{readPr})).resolves.toBeNull();
    expect(readPr).not.toHaveBeenCalled();
  });
  it('Runner首报结果仍需真实合并，不能因coding=false遗漏CM类型',async()=>{
    const readPr=vi.fn().mockResolvedValue({url,state:'OPEN',mergedAt:null});
    await expect(verifyTaskCompletionPr({task_type:'coding_workflow'},{result:{pr_url:url,merged:true}},{readPr})).rejects.toMatchObject({code:'PR_NOT_MERGED'});
    expect(readPr).toHaveBeenCalledOnce();
  });
  it.each(['code_review','pr_review','research'])('%s显式DB或顶层交付PR仍需MERGED',async task_type=>{
    const readPr=vi.fn().mockResolvedValue({url,state:'OPEN',mergedAt:null});
    await expect(verifyTaskCompletionPr({task_type,pr_url:url},{},{readPr})).rejects.toMatchObject({code:'PR_NOT_MERGED'});
    await expect(verifyTaskCompletionPr({task_type},{pr_url:url},{readPr})).rejects.toMatchObject({code:'PR_NOT_MERGED'});
    expect(readPr).toHaveBeenCalledTimes(2);
  });
  it.each([{task_type:'research',payload:{work_kind:'coding_mutation'}},{task_type:'harness_initiative'}])('明确开发合同%s仍核验嵌套交付',async task=>{
    const readPr=vi.fn().mockResolvedValue({url,state:'OPEN',mergedAt:null});
    await expect(verifyTaskCompletionPr(task,{result:{pr_url:url}},{readPr})).rejects.toMatchObject({code:'PR_NOT_MERGED'});
  });
});

it('研发 PR 未经独立验收即使已合并也不能结单', async () => {
  const task = {task_type:'dev', payload:{work_kind:'coding_mutation'}, result:{
    coding_pathway_verification:{pr_url:url,head_sha:'a'.repeat(40)},
  }};
  const readPr = async () => ({ url, state:'MERGED', mergedAt, headRefOid:'a'.repeat(40) });
  await expect(verifyTaskCompletionPr(task, {}, {readPr})).rejects.toMatchObject({code:'PR_MERGE_UNVERIFIED'});
});
