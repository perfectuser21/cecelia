import {it, expect, vi} from 'vitest';
import {fixture} from './qa-authored-delivery-fixture.js';
import {liveQaStageContext} from './poteto-qa-issuer.mjs';
import author from './qa-author-contract.cjs';
import {stageDecisionSchema} from './poteto-qa-stage-review.mjs';

const criterion='业务回归与独立验证、主线读回。不改客户数据，不外发。';
const after='主线读回';
function sample(){
  const {task,pin,pull}=fixture({headed:true,workspace:true});
  const selection=task.result.coding_pathway_selection;
  selection.acceptance.splice(1,Infinity,criterion);
  task.result.coding_pathway_stage_verification.pending_criteria=[criterion];
  pin.criteria_sha256=author.criteriaDigest(selection.acceptance);
  const context=liveQaStageContext(task,pin,pull);
  const plan={criterion,before:criterion.replace(after,''),after};
  const {repo,base,head,pr}=context.identity;
  const merge={repo,base,head,pr,branch:'main',merged:true,merge_sha:'d'.repeat(40)};
  return {context,plan,verifyPlan:vi.fn(async()=>true),verifyBefore:vi.fn(async()=>true),
    readMerge:vi.fn(async()=>merge),verifyAfter:vi.fn(async()=>true)};
}
async function check(args){
  const {verifyMixedStage}=await import('./poteto-qa-mixed-stage.mjs');
  return verifyMixedStage(args);
}
it('原单整项枚举无法单独后移其中一句，隔离工具必须保持原文并分阶段核对',async()=>{
  const a=sample();
  const schema=stageDecisionSchema({eligible:a.context.stagePending,input_sha256:'1'.repeat(64)});
  expect(schema.properties.pending_criteria.items.enum).not.toContain(after);
  const orig=structuredClone(a.context);
  a.readMerge.mockResolvedValueOnce(null);
  const pre=await check(a);
  expect(pre.status).toBe('pending_readback');
  expect(a.verifyAfter).not.toHaveBeenCalled();
  expect(await check(a)).toEqual({status:'verified',merge_sha:'d'.repeat(40),digest:pre.digest});
  expect(a.context).toEqual(orig);
});
it.each(['verifyPlan','verifyBefore','verifyAfter'])('%s 缺证必须拒绝',async key=>{
  const a=sample();a[key].mockResolvedValue(false);
  await expect(check(a)).rejects.toThrow();
  if(key!=='verifyAfter')expect(a.readMerge).not.toHaveBeenCalled();
});
it.each(['repo','pr','base','head','branch','merged','merge_sha'])('拒绝读回漂移 %s',async key=>{
  const a=sample(),merge=await a.readMerge();
  a.readMerge.mockResolvedValue({...merge,[key]:'wrong'});
  await expect(check(a)).rejects.toThrow();
  expect(a.verifyAfter).not.toHaveBeenCalled();
});
it('不得丢弃合前的安全条件',async()=>{
  const a=sample();a.plan.before=a.plan.before.replace('不外发','');
  await expect(check(a)).rejects.toThrow();
  expect(a.verifyBefore).not.toHaveBeenCalled();
});
