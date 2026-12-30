import express from 'express';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { registerTaskReadRoutes } from '../task-read-routes.js';

vi.mock('../../lib/managed-delivery-status.js', () => ({attachManagedDelivery:async()=>{}}));
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const run = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

it('普通历史任务无范围收据时可继续，受限分支缺收据则拒绝', async () => {
  const task = {id,status:'in_progress',task_type:'codex_dev',payload:{current_run_id:run,branch:'cp-legacy'}};
  const pool = {query:vi.fn(async sql => ({rows:sql.includes('SELECT * FROM tasks') ? [task] : []}))};
  const app = express(), router = express.Router();
  registerTaskReadRoutes(router,pool); app.use('/tasks',router);
  const read = () => request(app).get(`/tasks/${id}`).query({director_scope_run:run});
  const legacy = await read();
  expect(legacy.status).toBe(200);
  expect(legacy.body.director_scope_authority.scope).toBeNull();
  task.payload.branch = 'cp-f1scope-v1-ci_tests-0123456789abcdef';
  const scoped = await read();
  expect(scoped.status).toBe(409);
  expect(scoped.body.error).toBe('director_scope_route_missing');
});

it('序列任务只从本次派工回执返回绑定型号和强度，篡改或缺回执一律拒绝',async()=>{
  const selection={model:'gpt-6.2-sol',reasoning_effort:'high',coding_task_type:'review'};
  const task={id,status:'in_progress',task_type:'codex_dev',payload:{current_run_id:run,branch:'cp-serial',work_kind:'coding_mutation',repo:'cecelia',
    change_kind:'capability_change',routing_receipt_id:'receipt',director_request:true,director_request_options:{},...selection}};
  const receipt={id:'receipt',task_id:id,router_version:'work-router-v1',work_kind:'coding_mutation',canonical_task_type:'codex_dev',
    pipeline:'agent_development',orchestrator:'codex-bridge',change_kind:'capability_change',repo:'cecelia',impact_contract_required:false,
    map_scope_validation_version:'active-business-node-v1',evidence:{director_model_selection:selection}};
  const pool={query:async sql=>({rows:sql.includes('SELECT * FROM tasks')?[structuredClone(task)]:[receipt]})};
  const app=express(),router=express.Router();
  registerTaskReadRoutes(router,pool);app.use('/tasks',router);
  const read=()=>request(app).get('/tasks/'+id).query({director_scope_run:run});
  expect((await read()).body.director_scope_authority).toEqual({run_id:run,scope:null,model_selection:selection});
  for(const patch of [{work_kind:'invalid'},{model:'gpt-6.1-sol'},{reasoning_effort:'medium'},{coding_task_type:'general'}]){
    Object.assign(task.payload,patch);
    expect((await read()).status).toBe(409);
    Object.assign(task.payload,selection,{work_kind:'coding_mutation'});
  }
  const explicit={model:'gpt-6.3-astra',service_tier:'fast'};
  task.payload.service_tier='fast';
  expect((await read()).status).toBe(409);
  Object.assign(selection,explicit);
  Object.assign(task.payload,selection);
  expect((await read()).status).toBe(409);
  task.payload.director_request_options=explicit;
  expect((await read()).body.director_scope_authority.model_selection).toEqual(selection);
  delete task.payload.service_tier;
  expect((await read()).status).toBe(409);
  delete receipt.evidence.director_model_selection;
  expect((await read()).status).toBe(409);
  delete task.payload.director_request_options;
  for(const key of Object.keys(selection))delete task.payload[key];
  expect((await read()).status).toBe(200);
});
