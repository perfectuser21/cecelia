import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { beginBrainLaunch, finishBrainLaunch } from '../../drain.js';
import { seedTask } from '../helpers/task-lease-pg-fixture.js';

export async function readRunnerStatus() {
  const router = (await import('../../routes/brain-meta.js')).default;
  const app = express().use('/api/brain', router);
  const response = await request(app).get('/api/brain/runner-status');
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect(response.body.ok).toBe(true);
  return response.body;
}

export function runnerStatusCases({ context, claim, calculateBudget }) {
  async function task(payload = {}) {
    const runId = randomUUID();
    const taskId = await seedTask(context.pool, { status: 'in_progress', payload: { current_run_id: runId, ...payload } });
    await context.pool.query('INSERT INTO task_runs(task_id,run_id) VALUES($1,$2)', [taskId, runId]);
    return { taskId, runId, alive: true };
  }

  describe('runner-status', () => {
    it('前 21 条有头记账不遮挡真实进程，三区和过载按调度有效容量展示', async () => {
      vi.stubEnv('CECELIA_LOCAL_EXECUTION_ENABLED', 'false');
      context.fleetSlots = 2;
      for (let i = 0; i < 21; i++) await claim({ payload: { headed_manual: true } });
      const live = await task({ dispatched_account: 'team2', dispatched_model: 'test-model' });
      const unknown = await task();
      const internal = await task({ decomposition: '' });
      context.processes = [live, internal];
      const budget = await calculateBudget();
      const { total, zones: { user, cecelia, taskPool } } = await readRunnerStatus();
      expect(taskPool.slots.filter(s => s.active).map(s => s.task_id)).toEqual([live.taskId]);
      expect(total).toBe(2);
      expect(total).toBe(budget.resources.effectiveSlots);
      expect(user).toMatchObject({ used: 0, slots: [] });
      expect(cecelia).toMatchObject({ used: 1, slots: [{ zone: 'cecelia', task_id: internal.taskId, active: true, occupied: true }] });
      expect(taskPool.used).toBe(budget.taskPool.used);
      expect(taskPool.used).toBe(2);
      expect(taskPool.slots).toHaveLength(2);
      expect(taskPool.slots).toContainEqual(expect.objectContaining({
        task_id: live.taskId, task_title: 'lease test ' + live.taskId, task_type: 'data',
        account_id: 'team2', model: 'test-model', duration_ms: expect.any(Number), zone: 'taskPool', occupied: true,
      }));
      expect(taskPool.slots).toContainEqual(expect.objectContaining({ task_id: unknown.taskId, occupied: true, active: false }));
    });

    it('零进程或进程注册表不可读时保留调度占位，不点亮任何任务', async () => {
      vi.stubEnv('CECELIA_LOCAL_EXECUTION_ENABLED', 'true');
      await task();
      await task({ requires_cortex: true });
      for (const unavailable of [false, true]) {
        context.registryError = unavailable;
        const { total, zones } = await readRunnerStatus();
        expect(total).toBe(11);
        for (const zone of [zones.taskPool, zones.cecelia]) {
          expect(zone.used).toBe(1);
          expect(zone.slots.filter(s => s.active)).toEqual([]);
          expect(zone.slots.filter(s => s.occupied)).toHaveLength(1);
        }
        expect(zones.taskPool.slots.filter(s => !s.occupied)).toHaveLength(9);
      }
    });

    it('死亡、不同轮次、已结束和启动中的任务没有在跑证据', async () => {
      const dead = await task(), stale = await task(), ended = await task(), launching = await task();
      await context.pool.query("UPDATE task_runs SET ended_at=now(), status='failed' WHERE run_id=$1", [ended.runId]);
      context.processes = [{ ...dead, alive: false }, { ...stale, runId: randomUUID() }, ended];
      const token = beginBrainLaunch(launching.taskId);
      try {
        const { zones: { taskPool } } = await readRunnerStatus();
        expect(taskPool.used).toBe(4);
        expect(taskPool.slots.filter(s => s.active)).toEqual([]);
      } finally { finishBrainLaunch(token); }
    });

    it('复核时认领改变保留原占位，首次观测后新增的任务不混进本次快照', async () => {
      const original = await claim();
      const query = context.pool.query.bind(context.pool);
      let changed = false;
      vi.spyOn(context.pool, 'query').mockImplementation(async (...args) => {
        const result = await query(...args);
        if (!changed && result.rows[0]?.independent_tasks?.length) {
          changed = true;
          await query("UPDATE tasks SET claimed_at=claimed_at+interval '1 microsecond' WHERE id=$1", [original]);
          await seedTask({ query }, { status: 'in_progress' });
        }
        return result;
      });
      const { zones: { taskPool } } = await readRunnerStatus();
      expect(changed).toBe(true);
      expect(taskPool.used).toBe(1);
      expect(taskPool.slots.filter(s => s.task_id).map(s => s.task_id)).toEqual([original]);
      expect(taskPool.slots.some(s => s.active)).toBe(false);
    });
  });
}
