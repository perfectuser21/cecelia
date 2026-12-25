import { beforeEach, expect, it, vi } from 'vitest';
import { callbackFixture, pool } from './helpers/http-callback-fixture.js';

beforeEach(() => vi.clearAllMocks());

for (const entry of ['HTTP', 'worker']) {
  it.each([
    [5, 1],
    [1, 0],
  ])(`${entry} 开发完成后不派评审（已完成 %i，未完成 %i）`, async (completed, pending) => {
    const pr_url = 'https://github.com/perfectuser21/cecelia/pull/42';
    const { task, invoke, client } = await callbackFixture({ task_type: 'dev', project_id: 'project-1' });
    const { createTask } = await import('../actions.js');
    const query = pool.query.getMockImplementation();
    pool.query.mockImplementation(async (sql, ...args) => {
      if (sql.includes('FROM okr_initiatives')) return { rows: [{ type: 'project' }] };
      if (sql.includes("task_type = 'code_review'")) return { rows: [] };
      if (sql.includes('COUNT(*)') && sql.includes("task_type = 'dev'")) {
        return { rows: [{ cnt: sql.includes('completed_at') ? completed : pending }] };
      }
      return query(sql, ...args);
    });

    if (entry === 'HTTP') {
      expect((await invoke({ pr_url })).status).toBe(200);
    } else {
      const { processExecutionCallback } = await import('../callback-processor.js');
      const result = await processExecutionCallback({ task_id: task.id, status: 'AI Done', pr_url, result: {} }, pool);
      expect(result.newStatus).toBe('completed');
    }
    await vi.dynamicImportSettled();
    expect(client.query.mock.calls.find(([sql]) => sql.includes('UPDATE tasks'))[1][1]).toBe('completed');
    expect(createTask).not.toHaveBeenCalledWith(expect.objectContaining({ task_type: 'code_review' }));
  });

  it.each([['task_error', 'dev'], ['network', 'dev'], ['network', 'codex_dev']])(`${entry} 开发失败只记录诊断，不重派（%s，%s）`, async (failure, task_type) => {
    const { task, invoke, client } = await callbackFixture({ task_type, project_id: 'project-1', payload: { sequence_order: 1 } });
    const { classifyFailure, handleTaskFailure } = await import('../quarantine.js');
    classifyFailure.mockReturnValueOnce({ class: failure, retry_strategy: { should_retry: failure === 'network' } });
    const { diagnoseCiFailure } = await import('../ci-diagnostics.js');
    diagnoseCiFailure.mockResolvedValue({ failure_class: 'compile' });
    const pr_url = 'https://github.com/perfectuser21/cecelia/pull/42';
    const data = { pr_url, status: 'AI Failed', result: { error: 'TypeScript error TS2345' } };
    if (entry === 'HTTP') {
      expect((await invoke(data)).status).toBe(200);
      expect(diagnoseCiFailure).toHaveBeenCalledWith({ prUrl: pr_url, taskId: task.id }, {});
      const metadata = pool.query.mock.calls.find(([sql]) => sql.includes('SET metadata'));
      expect(JSON.parse(metadata[1][1])).toMatchObject({ dev_failure_class: 'code_error', ci_diagnosis: { failure_class: 'compile' } });
    } else {
      const { processExecutionCallback } = await import('../callback-processor.js');
      await processExecutionCallback({ task_id: task.id, ...data }, pool);
      const update = pool.query.mock.calls.find(([sql]) => sql.includes('SET payload = COALESCE'));
      expect(JSON.parse(update[1][1])).toMatchObject({ failure_class: failure });
    }
    expect(client.query.mock.calls.find(([sql]) => sql.includes('UPDATE tasks'))[1][1]).toBe('failed');
    expect(pool.query.mock.calls.filter(([sql]) => /SET status = '(queued|blocked|cancelled)'/.test(sql))).toEqual([]);
    expect(handleTaskFailure).not.toHaveBeenCalled();
    const { processEvent } = await import('../thalamus.js');
    expect(processEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'task_failed' }));
  });
}

it('非编程任务仍按网络错误退避', async () => {
  const { invoke } = await callbackFixture({ task_type: 'research' });
  const { classifyFailure } = await import('../quarantine.js');
  const until = new Date(Date.now() + 60000).toISOString();
  classifyFailure.mockReturnValueOnce({ class: 'network', retry_strategy: { should_retry: true, next_run_at: until } });
  expect((await invoke({ status: 'AI Failed', result: { error: 'network' } })).status).toBe(200);
  const block = pool.query.mock.calls.find(([sql]) => sql.includes("SET status = 'blocked'"));
  expect(block[1].slice(1, 3)).toEqual(['network', until]);
});
