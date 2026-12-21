import {expect,it,vi} from 'vitest';
import {readMainMerge, splitMainReadback} from './poteto-qa-mixed-readback.mjs';
const identity={repo:'example/project',pr:22,base:'b'.repeat(40),head:'a'.repeat(40)};
const sha='c'.repeat(40), tree='d'.repeat(40);
const pull={number:22,base:{repo:{full_name:identity.repo},ref:'main',sha:identity.base},
  head:{sha:identity.head},state:'closed',merged:true,merge_commit_sha:sha};
const commit={sha,parents:[{sha:identity.base}],commit:{tree:{sha:tree}}};
function source(){
  return vi.fn(async path=>({
    'pulls/22':pull,['commits/'+sha]:commit,
    ['commits/'+identity.head]:{...commit,sha:identity.head},
    ['compare/'+sha+'...main']:{status:'ahead',merge_base_commit:{sha}},
  })[path]);
}
it('分期只提取主线读回，完整保留前后安全条件',()=>{
  const criterion='不外发、主线读回。不写库。';
  expect(splitMainReadback(criterion)).toEqual({criterion,before:'不外发、。不写库。',after:'主线读回'});
  for(const bad of ['禁止主线读回','主线读回','A、主线读回、主线读回','A、主线读回和安全核对'])
    expect(()=>splitMainReadback(bad)).toThrow();
});
it('开放的 PR 即使有预合并 SHA 也保持待验',async()=>{
  const get=source().mockResolvedValueOnce({...pull,state:'open',merged:false});
  expect(await readMainMerge(identity,get)).toBeNull();
  expect(get).toHaveBeenCalledTimes(1);
});
it('核对主线归属、提交父节点及实际候选树',async()=>{
  expect(await readMainMerge(identity,source())).toMatchObject({...identity,merged:true,merge_sha:sha});
});
it.each([
  [1,{...pull,merged:false}], [1,{...pull,number:23}], [1,{...pull,head:{sha:sha}}],
  [2,{...commit,parents:[]}], [3,{...commit,sha:identity.head,commit:{tree:{sha:sha}}}],
  [4,{status:'diverged',merge_base_commit:{sha}}],[4,{status:'ahead',merge_base_commit:{sha:tree}}],
])('读回环节 %i 对象或血缘不符即拒绝',async(index,value)=>{
  const get=source();let calls=0;
  await expect(readMainMerge(identity,async path=>++calls===index?value:get(path))).rejects.toThrow();
});
