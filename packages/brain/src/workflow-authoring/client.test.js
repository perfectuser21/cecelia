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
  it.each(['workflow-authoring', 'openclaw'])('续接 %s 来源任务，保留登记身份并回读完成状态', async source => {
    const request = { request_key:'session-one', operation:'create', goal:'创建分析流程', actor:'openclaw' };
    const receipt = { key:'analysis', version:'1.0.0', workflow_id:'22222222-2222-4222-8222-222222222222',
      definition_sha256:'b'.repeat(64), readback_verified:true };
    const registered = { stage:'completed', request, outputs:{ register:receipt } };
    const legacy = source === 'openclaw';
    let task = legacy ? { id:ID, status:'in_progress', payload:{ workflow_authoring:true, source },
      claimed_by:'workflow-authoring:2bee6aa1a78cb9560202ec07' } : undefined;
    const writes = [];
    const fetch = async (url, { method, body }) => {
      const path = new URL(url).pathname;
      const data = body && JSON.parse(body);
      if (method !== 'GET') writes.push([method, path, data]);
      let result;
      if (method === 'POST' && path === '/tasks') {
        expect(task).toBeUndefined();
        task = { ...data, id:ID, status:'queued' };
        result = task;
      } else if (method === 'POST' && path === `/tasks/${ID}/claim`) {
        task.claimed_by = data.claimer;
        result = task;
      } else if (path === `/tasks/${ID}` && ['GET','PATCH'].includes(method)) {
        if (method === 'PATCH') Object.assign(task, data);
        result = task;
      } else if (method === 'POST' && path === `/workflow-authoring/runs/${ID}/init`) {
        result = { stage:'intake' };
      } else if (method === 'GET' && path === `/workflow-authoring/runs/${ID}`) {
        result = registered;
      } else throw Error(`意外请求 ${method} ${path}`);
      return { ok:true, json:async () => structuredClone(result) };
    };
    const client = createAuthoringClient({ fetch, base:'http://fixture.invalid', token:'' });
    const id = legacy ? task.id : (await client.start(request)).task_id;
    expect(task.payload.source).toBe(source);
    writes.length = 0;
    const resumed = await client.start(request, id);
    expect(writes).toEqual([['POST', `/workflow-authoring/runs/${ID}/init`, request]]);
    await client.finish(resumed.task_id);
    expect(task).toMatchObject({ id:ID, status:'completed', payload:{ source },
      result:{ actor:request.actor, evidence:[`workflows:${receipt.workflow_id}`, `definition:${receipt.definition_sha256}`] } });
    expect(writes[1].slice(0,2)).toEqual(['PATCH', `/tasks/${ID}`]);
    expect(writes[1][2]).not.toHaveProperty('payload');
    expect(await client.start(request, id)).toEqual({ task_id:ID, state:registered });
    expect(writes).toHaveLength(2);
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
