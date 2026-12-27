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
