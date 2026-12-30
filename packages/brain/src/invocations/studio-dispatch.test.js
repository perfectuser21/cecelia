import { createHash } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import { buildLastRunResult } from '../lib/callback-utils.js';
import { studioSubmitter } from './studio-dispatch.js';

function scenario(error) {
  const envelope={release_id:'frozen'};
  const task={id:'parent',payload:{invocation:{request_key:'一笔原单',envelope}}};
  const child={task_id:'child',run_id:'run'};
  const text=JSON.stringify({outputs:{status:'pass'}});
  const receipt={...child,input_set:createHash('sha256').update('一笔原单').digest('hex'),output_sha256:createHash('sha256').update(text).digest('hex')};
  const db={query:vi.fn(async()=>({rowCount:1}))};
  const submit=vi.fn(async()=>{if(error)throw error;return {text,receipt};});
  const fetchFn=vi.fn(async()=>({ok:true}));
  const run=studioSubmitter(db,task,envelope,{submit,fetchFn});
  return {db,submit,fetchFn,run,child,text,envelope};
}

it('同一原单限定输入集，保存独立运行证据，回执原样进子任务',async()=>{
  const {db,submit,fetchFn,run,child,text,envelope}=scenario();
  const context={review:true,request:{},onHeartbeat:vi.fn()};
  await run(child,context);
  expect(submit).toHaveBeenCalledWith(child,envelope,{...context,inputSet:createHash('sha256').update('一笔原单').digest('hex')});
  expect(db.query).toHaveBeenCalledOnce();
  expect(db.query.mock.calls[0][1][0]).toBe(child.task_id);
  expect(db.query.mock.calls[0][1][1]).not.toContain('outputs');
  expect(fetchFn).toHaveBeenCalledOnce();
  const body=JSON.parse(fetchFn.mock.calls[0][1].body);
  expect(body).toMatchObject({...child,status:'AI Done'});
  expect(buildLastRunResult(body).result_summary).toBe(text);
});
it.each([true,false])('能否确认远端退出 %s，未确认时禁止合成终态',async stopped=>{
  const {submit,run,child,fetchFn}=scenario(Object.assign(Error('不可信远端正文'),{executionStopped:stopped}));
  if(stopped){
    await run(child,{});
    expect(JSON.parse(fetchFn.mock.calls[0][1].body)).toMatchObject({...child,status:'AI Failed'});
    expect(fetchFn.mock.calls[0][1].body).not.toContain('不可信');
  }else{
    await expect(run(child,{})).rejects.toMatchObject({executionStopped:false});
    expect(fetchFn).not.toHaveBeenCalled();
  }
  expect(submit).toHaveBeenCalledOnce();
});
it('回调无法确认不重交远程执行或补造失败回执',async()=>{
  const {submit,run,child,fetchFn}=scenario();
  fetchFn.mockResolvedValueOnce({ok:false});
  await expect(run(child,{})).rejects.toThrow(/unconfirmed/);
  expect(submit).toHaveBeenCalledOnce();
  expect(fetchFn).toHaveBeenCalledOnce();
});

it('核验者只收到原运行账里的受控摘要，不能把样本运行号当成执行运行号',async()=>{
  const {db,child,run,text}=scenario();
  await run(child,{});
  const payload=JSON.parse(db.query.mock.calls[0][1][1]);
  Object.assign(payload,{status:'completed',execution_stopped:true,management_inputs_sha256:'c'.repeat(64),
    machine_id:'us-mac-m4',access:'management-read-only/v1',untrusted:'外部文本'});
  db.query.mockResolvedValue({rows:[{payload}]});
  const observed=await run.readEvidence({...child,result:text});
  expect(observed).toMatchObject({...child,management_inputs_sha256:'c'.repeat(64)});
  expect(observed).not.toHaveProperty('untrusted');
  for(const bad of [{run_id:'other'},{task_id:'another'},{result:text+'edited'}]){
    await expect(run.readEvidence({...child,result:text,...bad})).rejects.toThrow();
  }
  db.query.mockResolvedValue({rows:[{payload},{payload}]});
  await expect(run.readEvidence({...child,result:text})).rejects.toThrow();
});

it('执行和核验成对一致也不能在第二个活动更换整单原件',async()=>{
  const {db,child,run,text}=scenario();
  await run(child,{});
  const receipt=JSON.parse(db.query.mock.calls[0][1][1]);
  const read=async(ref,digest)=>{
    const payload={...receipt,...ref,status:'completed',execution_stopped:true,management_inputs_sha256:digest};
    db.query.mockResolvedValueOnce({rows:[{payload}]});
    return run.readEvidence({...ref,result:text});
  };
  const next={task_id:'next',run_id:'second'};
  await read(child,'a'.repeat(64));
  await expect(read(next,'b'.repeat(64))).rejects.toThrow('studio_evidence_unconfirmed');
  await expect(read(next,'a'.repeat(64))).resolves.toMatchObject(next);
});
