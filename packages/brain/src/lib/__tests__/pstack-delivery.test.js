import {describe,expect,it,vi} from 'vitest';
import {verifyTaskCompletionPr} from '../task-completion-pr.js';
import {checkCodingDelivery} from '../coding-delivery-readback.js';
const head='a'.repeat(40),base='b'.repeat(40),merge='c'.repeat(40);
const repo='perfectuser21/cecelia',url='https://github.com/'+repo+'/pull/42';
const task={
  id:'0ff14eb1-c75d-4dfb-8f90-6d173a149ff0',task_type:'dev',executor_kind:'headed-session',claimed_by:'owner',status:'in_progress',
  payload:{repo:'cecelia',branch:'cp-demo',base_sha:base,work_kind:'coding_mutation',headed_manual:'true',
    routing_receipt_id:'70e4dc66-7577-428d-979e-00650e9f7316'},pr_url:url,
  result:{pr_url:url,actor:'owner',facts:['运行基线和候选'],head_sha:head,evidence:[
    {verifier:'reviewer',base_sha:base,head_sha:head,path:url+'#issuecomment-123',command:'npm test',result:'PASS'}]},
};
const pr={url,baseRefName:'main',headRefName:'cp-demo',isCrossRepository:false,state:'MERGED',headRefOid:head,
  baseRefOid:base,mergeCommit:{oid:merge},mergedAt:'2026-12-28T00:00:00Z'};
const read=async args=>args[0]==='pr'?[{bucket:'pass'}]:args[1].includes('/compare/')?{status:'identical',ancestor:merge}:{base};
const run=(input=task,data=pr)=>verifyTaskCompletionPr(input,{},{
  verifyDirector:async()=>null,readPr:async()=>data,verifyDelivery:(t,p,_,b)=>checkCodingDelivery(t,p,read,b)});
describe('P-Stack 原生交付记录',()=>{
  it('无二次评分表，按真实 PR 对应的提交和基线读回',async()=>{
    expect(await run()).toMatchObject({url,headSha:head,mergedAt:pr.mergedAt});
  });
  it.each([{headRefOid:base},{headRefName:'cp-other'},{isCrossRepository:true},{state:'OPEN'},{mergeCommit:null}])('拒绝错误合并 %o',async patch=>{
    await expect(run(task,{...pr,...patch})).rejects.toThrow();
  });
  it('仅交 PR 核实同一开放候选与实际检查，不写合并',async()=>{
    const readPr=vi.fn(async()=>({...pr,state:'OPEN',mergeCommit:null,mergedAt:null,isDraft:false,autoMergeRequest:null,
      mergeable:'MERGEABLE',mergeStateStatus:'CLEAN',reviewDecision:''}));
    const result=await verifyTaskCompletionPr({...task,payload:{...task.payload,delivery_scope:'pr_only'}},{},
      {readPr,readChecks:async()=>[{bucket:'pass'}]});
    expect(result).toMatchObject({url,headSha:head});
    expect(result.mergedAt).toBeUndefined();
    expect(readPr).toHaveBeenCalledTimes(2);
  });
});

const runUrl = 'https://github.com/' + repo + '/actions/runs/7613';
const success = {id:7613,repository:{full_name:repo},head_sha:merge,status:'completed',conclusion:'success'};
function withReadback(path) {
  const input=structuredClone(task);
  input.result.evidence.push({...task.result.evidence[0],verifier:'owner',path});
  return input;
}

it.each([
  ['同版运行',runUrl,{},true],
  ['明确重跑次数',runUrl+'/attempts/2',{run_attempt:2},true],
  ['另一轮重跑',runUrl+'/attempts/2',{run_attempt:3},false],
  ['候选的 CI',runUrl,{head_sha:head},false],
  ['旧版作业链接',runUrl+'/job/123#step:1:1',{head_sha:base},false],
  ['另一运行',runUrl,{id:123},false],
  ['未完成',runUrl,{status:'in_progress'},false],
  ['未成功',runUrl,{conclusion:'failure'},false],
  ['跨仓回执',runUrl,{repository:{full_name:'perfectuser21/other'}},false],
  ['跨仓地址',runUrl.replace('/cecelia/','/other/'),{},false],
  ['无效运行标识',runUrl+'x',{},false],
])('%s 原生交付取回 GitHub Actions 实际结果，错版留待同单复验',async (_,path,patch,ok)=>{
  const readRun=async args=>{
    if(!args[1].includes('/actions/runs/'))return read(args);
    expect(args[1]).toBe('repos/'+repo+'/actions/runs/7613'+(path.includes('/attempts/')?'/attempts/2':''));
    return {...success,...patch};
  };
  const result=verifyTaskCompletionPr(withReadback(path),{},{
    verifyDirector:async()=>null,readPr:async()=>pr,
    verifyDelivery:(t,p,_,b)=>checkCodingDelivery(t,p,readRun,b)});
  if(ok)await expect(result).resolves.toMatchObject({url,headSha:head});
  else await expect(result).rejects.toMatchObject({reason:'pr_evidence_pending'});
});

it.each(['/tmp/result','https://example.com/receipts/5'])('保留非 Actions 原件 %s，不访问任意地址',async path=>{
  const readPrData=vi.fn(read);
  await expect(checkCodingDelivery(withReadback(path),pr,readPrData)).resolves.toBe(true);
  expect(readPrData).toHaveBeenCalledTimes(3);
});
