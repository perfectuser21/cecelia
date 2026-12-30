import { createHash } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import { buildLastRunResult } from '../lib/callback-utils.js';
import { studioSubmitter } from './studio-dispatch.js';

function scenario(error) {
  const envelope={release_id:'frozen'};
  const task={id:'parent',payload:{invocation:{request_key:'一笔原单',envelope}}};
  const child={task_id:'child',run_id:'run'};
  const text=JSON.stringify({outputs:{status:'pass'}});
  const receipt={...child,output_sha256:createHash('sha256').update(text).digest('hex')};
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
