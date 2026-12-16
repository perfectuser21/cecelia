import { describe, it, expect, vi } from 'vitest';
import { createAuthoringClient } from '../../../workflows/skills/workflow-authoring/scripts/client.mjs';

const ID = '11111111-1111-4111-8111-111111111111';
describe('OpenClaw 工作流管理调用器', () => {
  it.each([false,true])('已有任务=%s，认领后才初始化且保留创建/重用边界', async existing => {
    const calls = [];
    let payload = existing ? { workflow_authoring:true, source:'openclaw', mode:'headed' } : undefined;
    const fetch = async (url, options) => {
      const path = new URL(url).pathname, body = options.body && JSON.parse(options.body);
      calls.push([path, options.method, body]);
      let result = {};
      if (path.endsWith('/tasks') && options.method === 'POST') {
        payload = body.payload;
        result = { id:ID, status:'queued', payload };
      }
      if (path.endsWith(`/tasks/${ID}`) && options.method === 'GET') result = { id:ID,status:'queued',payload };
      if (path.endsWith('/init')) result = { stage:'intake',revision:0 };
      return { ok:true,json:async()=>result };
    };
    const c = createAuthoringClient({ fetch, base:'http://localhost:5221/api/brain' });
    const result = await c.start({ request_key:'session-one',operation:'create',goal:'创建分析流程',actor:'openclaw' }, existing ? ID : undefined);
    expect(result.task_id).toBe(ID);
    expect(calls.some(([path,method])=>path==='/api/brain/tasks'&&method==='POST')).toBe(!existing);
    expect(calls.map(x=>x[0])).toEqual([...(existing?[]:['/api/brain/tasks']),`/api/brain/tasks/${ID}`,`/api/brain/tasks/${ID}/claim`,`/api/brain/tasks/${ID}`,`/api/brain/workflow-authoring/runs/${ID}/init`]);
    if (!existing) {
      expect(calls[0][2]).toMatchObject({
        task_type:'research', trigger_source:'user', source_id:'workflow-authoring:session-one',
        payload:{ workflow_authoring:true, source:'workflow-authoring', mode:'headed' },
      });
    }
    expect(calls.at(-2).slice(1)).toEqual(['PATCH', {status:'in_progress'}]);
    expect(calls.at(-1)[2].actor).toBe('openclaw');
    const claim=calls.find(([path])=>path.endsWith('/claim'));
    expect(claim[1]).toBe('POST');
    expect(claim[2]).toEqual({claimer:'workflow-authoring:2bee6aa1a78cb9560202ec07'});
  });
  it('未注册完成不能收尾任务', async () => {
    const fetch = vi.fn(async () => ({ok:true,json:async()=>({stage:'verify'})}));
    const c = createAuthoringClient({fetch});
    await expect(c.finish(ID)).rejects.toThrow('登记');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('服务器拒绝时不推进或伪造回执', async () => {
    const fetch = vi.fn(async () => ({ok:false,status:409,json:async()=>({message:'版本冲突'})}));
    const c = createAuthoringClient({fetch});
    await expect(c.status(ID)).rejects.toThrow('版本冲突');
  });
});
