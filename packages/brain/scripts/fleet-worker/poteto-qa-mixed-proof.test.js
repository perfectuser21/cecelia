import {it,expect,vi} from 'vitest';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import author from './qa-author-contract.cjs';
import {checkMixedProof} from './poteto-qa-mixed-proof.mjs';

// 每次只在测试进程内为虚构的仓库和对象生成测试材料。
function sample(){
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const repo='example/demo',base='a'.repeat(40),head='b'.repeat(40),merge='c'.repeat(40);
  const criterion='校验边界、主线读回。不外发。',after='主线读回',before=criterion.replace(after,'');
  const acceptance=['样本检查',criterion],stagePending=[criterion];
  const identity={task_id:'abcdef12-0000-4000-8000-000000000000',repo,pr:1,base,head,criteria_sha256:author.criteriaDigest(acceptance)};
  const context={identity,acceptance,stagePending,developmentActor:'author'};
  const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
  const digest=hash([identity,acceptance,stagePending,criterion,before,after]);
  const proof=(stage,ref)=>sign(null,Buffer.from(JSON.stringify(['mixed-review-sandbox/v1','qa',digest,stage,ref])),privateKey).toString('base64url');
  const tree={sha:'f'.repeat(40)},get=vi.fn(async path=>({
    'pulls/1':{number:1,state:'closed',merged:true,base:{ref:'main',sha:base,repo:{full_name:repo}},head:{sha:head},merge_commit_sha:merge},
    ['commits/'+merge]:{sha:merge,parents:[{sha:base}],commit:{tree}},
    ['commits/'+head]:{sha:head,commit:{tree}},
    ['compare/'+merge+'...main']:{status:'identical',merge_base_commit:{sha:merge}},
  })[path]);
  const evidence=Buffer.from('isolated test evidence');
  return {context,reviewer:'qa',publicKey,get,evidence,proofs:{plan:proof('plan',null),
    before:proof('before',createHash('sha256').update(evidence).digest('hex')),after:proof('after',merge)}};
}
it('仅隔离：三段独立证明与实际读回同时成立才完成',async()=>{
  const a=sample();expect((await checkMixedProof(a)).status).toBe('verified');
  a.get.mockResolvedValueOnce({number:1,base:{ref:'main',repo:{full_name:'example/demo'},sha:'a'.repeat(40)},
    head:{sha:'b'.repeat(40)},merged:false,state:'open'});
  expect((await checkMixedProof(a)).status).toBe('pending_readback');
});
it.each(['plan','before','after','evidence','reviewer','identity','key'])('拒绝 %s 漂移',async field=>{
  const a=sample();
  if(field==='evidence')a.evidence=Buffer.from('other');
  else if(field==='reviewer')a.context.developmentActor=a.reviewer;
  else if(field==='identity')a.context.identity.pr++;
  else if(field==='key')a.publicKey=sample().publicKey;
  else a.proofs[field]=a.proofs[field==='before'?'plan':'before'];
  await expect(checkMixedProof(a)).rejects.toThrow();
  if(field!=='after')expect(a.get).not.toHaveBeenCalled();
});
