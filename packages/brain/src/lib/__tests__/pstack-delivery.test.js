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
