import {it,expect} from 'vitest';
import {mixedPlan} from './poteto-qa-mixed-plan.mjs';
const criterion='业务核实、主线读回。不外发。';
const context={identity:{repo:'perfectuser21/zenithjoy-workspace'},developmentRunId:null,
  acceptance:['前置',criterion],stagePending:[criterion]};
it('仅受管有头原单的单个明确混合项可拆，保留所有其他字句',()=>{
  expect(mixedPlan(context)).toEqual({criterion,before:'业务核实、。不外发。',after:'主线读回'});
});
it.each([{identity:{}},{stagePending:[criterion,criterion]},{stagePending:['主线读回']},
  {acceptance:[criterion]},{acceptance:['前置','另外一项']},{developmentRunId:'other'}])('不扩大到其他候选 %o',change=>{
  expect(mixedPlan({...context,...change})).toBeNull();
});
