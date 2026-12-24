import { beforeEach, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { registerTaskStatusRoutes } from '../tasks-status.js';

const fx = vi.hoisted(() => ({ connect: vi.fn(), verify: vi.fn(), emit: vi.fn() }));
vi.mock('../../db.js', () => ({ default: { connect: fx.connect } }));
vi.mock('../../lib/task-completion-pr.js', () => ({ verifyTaskCompletionPr: fx.verify }));
vi.mock('../../event-bus.js', () => ({ emit: fx.emit }));
const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
let app, task, calls, native, failWrite;
beforeEach(() => {
  app = express();
  app.use(express.json());
  registerTaskStatusRoutes(app);
  task = { id, task_type:'dev', status:'in_progress', payload:{}, result:{} };
  calls = [];
  native = failWrite = false;
  fx.emit.mockImplementation(async name => calls.push(name));
  fx.verify.mockReset();
  fx.connect.mockReset().mockResolvedValueOnce({
    release() { calls.push('release'); },
    async query(sql, params) {
      sql = sql.trim();
      if (/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)/.test(sql)) { calls.push(sql); return {rows:[]}; }
      if (sql.includes('FOR UPDATE')) { calls.push('lock'); return {rows:[{id}]}; }
      if (sql.includes('AS native_owned')) return {rows:[{native_owned:native}]};
      if (sql.startsWith('SELECT')) return {rows:[task]};
      if (sql.startsWith('UPDATE tasks') && sql.includes("status = 'blocked'")) {
        if (failWrite) throw Error('block write failed');
        calls.push(params[1]);
        return {rows:[{id,status:'blocked'}]};
      }
      throw Error('unexpected query: '+sql);
    },
  }).mockRejectedValue(Error('second connection waits for the same row'));
});
const complete = () => request(app).patch('/tasks/'+id).send({status:'completed'});

it.each([
  ['REVIEW_NOT_APPROVED', 'review_not_approved'],
  ['PR_NOT_MERGED', 'pr_not_merged'],
  ['PR_MERGE_UNVERIFIED', 'pr_identity_mismatch'],
])('结单拒绝 %s 仅用持锁连接写入阻塞，提交后才发布事件', async (code, reason) => {
  const review = code === 'REVIEW_NOT_APPROVED';
  if (review) Object.assign(task,{review_required_raw:'true',review_status:'pending'});
  else fx.verify.mockRejectedValue(Object.assign(Error(code),{code,reason}));
  const response = await complete();
  expect(response.status).toBe(422);
  expect(response.body.code).toBe(code);
  expect(fx.connect).toHaveBeenCalledOnce();
  expect(calls).toContain('ROLLBACK TO SAVEPOINT completion_check');
  expect(calls.filter(call => !/^(SAVEPOINT|ROLLBACK TO|lock)/.test(call)))
    .toEqual(['BEGIN',reason,'COMMIT','release','task:blocked']);
});
it('原生任务占用时拒绝写入和阻塞', async () => {
  native = true;
  expect((await complete()).status).toBe(409);
  expect(calls).toEqual(['BEGIN','lock','ROLLBACK','release']);
});
it('阻塞写入失败回滚且不发布事件', async () => {
  failWrite = true;
  task.review_required_raw = 'true';
  expect((await complete()).status).toBe(500);
  expect(calls.slice(-2)).toEqual(['ROLLBACK','release']);
  expect(calls).not.toContain('task:blocked');
});

it('通知失败不把已持久化的阻塞误报成事务失败', async () => {
  task.review_required_raw = 'true';
  fx.emit.mockRejectedValueOnce(Error('event unavailable'));
  const res = await complete();
  expect(res.status).toBe(422);
  expect(res.body.code).toBe('REVIEW_NOT_APPROVED');
  expect(calls.slice(-2)).toEqual(['COMMIT','release']);
});
