import {describe,it,expect,vi,beforeEach} from 'vitest';
import {callbackFixture,pool} from './helpers/http-callback-fixture.js';
const PR='https://github.com/perfectuser21/cecelia/pull/1';
beforeEach(()=>vi.clearAllMocks());
describe('真实HTTP callback的无PR判定且不重派',()=>{
  it.each([
    ['dev',{},null,'completed_no_pr'],
    ['dev',{},PR,'completed'],
    ['research',{},null,'completed'],
    ['dev',{decomposition:'true'},null,'completed'],
    ['dev',{decomposition:'known'},null,'completed_no_pr'],
    ['dev',{decomposition:'false'},null,'completed_no_pr'],
    ['dev',{harness_mode:'false'},null,'completed_no_pr'],
    ['dev',{next_action:'decompose'},null,'completed_no_pr'],
    ['dev',{decomposition:'known'},PR,'completed'],
    ['dev',{harness_mode:true},null,'completed'],
  ])('%s payload=%j pr=%s → %s',async(task_type,payload,pr_url,status)=>{
    const f=await callbackFixture({task_type,payload});
    const response=await f.invoke({pr_url});
    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    const updates=f.client.query.mock.calls.filter(([sql])=>sql.includes('UPDATE tasks'));
    expect(updates).toHaveLength(1);
    expect(updates[0][1][1]).toBe(status);
    expect(pool.query.mock.calls.some(([sql])=>sql.includes("SET status = 'queued'"))).toBe(false);
  });
  it('失败回执不会被无PR逻辑转成成功或重排',async()=>{
    const f=await callbackFixture({task_type:'dev'});
    expect((await f.invoke({status:'AI Failed',result:{error:'fixture'}})).status).toBe(200);
    expect(f.client.query.mock.calls.find(([sql])=>sql.includes('UPDATE tasks'))[1][1]).toBe('failed');
    expect(pool.query.mock.calls.some(([sql])=>sql.includes('SELECT retry_count'))).toBe(false);
  });
});
