import express from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { investigationRevision } from '../../lib/coding-investigation-contract.js';
import { codingReceipt } from './helpers/coding-pathway-receipt.js';

const query = vi.fn();
vi.mock('../../db.js', async () => ({
  default: (await import('./helpers/task-mutation-pool.js')).taskMutationFixturePool((...args) => query(...args)),
}));

const app = express();
const id = 'play-registration';
const old = codingReceipt(id).coding_pathway_selection;
const valid = { ...old, source_revision: investigationRevision };

beforeAll(async () => {
  app.use(express.json());
  app.use('/api/brain', (await import('../tasks.js')).default);
});

describe.each(['dev', 'codex_dev'])('首次登记 P-Stack 剧本 %s', task_type => {
  beforeEach(() => query.mockReset());

  async function register(selection, existing) {
    const result = existing ? { coding_pathway_selection: existing } : {};
    const task = { id, task_type, status: 'in_progress', claimed_by: old.actor, result, payload: {} };
    query.mockResolvedValueOnce({ rows: [task] }).mockResolvedValueOnce({ rows: [{ status: task.status }] });
    return request(app).patch('/api/brain/tasks/' + id).send({ result: { coding_pathway_selection: selection } });
  }

  it.each([
    ['未固定的版本', old],
    ['不存在的剧本', { ...valid, playbook: 'absent-play-probe' }],
    ['辅助技能', { ...valid, playbook: 'sharpen' }],
  ])('拒绝%s且不写入', async (_, selection) => {
    const response = await register(selection);
    expect(response.status).toBe(422);
    expect(response.body.code).toBe('CODING_PATHWAY_SELECTION_REQUIRED');
    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE tasks'))).toBe(false);
  });

  it.each(['bug-fix', 'feature', 'perf-issue', 'figure-it-out'])('允许原稿 %s', async playbook => {
    const selection = { ...valid, playbook };
    expect((await register(selection)).status).toBe(200);
    const update = query.mock.calls.find(([sql]) => sql.includes('UPDATE tasks'));
    expect(update[1]).toContain(JSON.stringify({ coding_pathway_selection: selection }));
  });

  it('旧版任务可以同值重送，不能替换已冻结的选择', async () => {
    expect((await register(old, old)).status).toBe(200);
    expect((await register(valid, old)).body.code).toBe('CODING_PATHWAY_SELECTION_IMMUTABLE');
  });
});
