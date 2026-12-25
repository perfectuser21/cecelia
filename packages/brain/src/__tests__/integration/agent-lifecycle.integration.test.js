/**
 * Agent Lifecycle Integration Test
 *
 * 覆盖 Cecelia 最核心的 agent 行为链路：
 *
 *   queued → in_progress → completed
 *
 * 这是"CI 说 brain 没问题，但 agent 没测到"问题的直接解法。
 * 全程通过 HTTP API 操作（模拟真实 agent 视角），使用真实 PostgreSQL。
 *
 * 场景 1: 任务创建 → 状态为 queued → DB 持久化
 * 场景 2: Agent 拾取任务 → PATCH in_progress → started_at 设置
 * 场景 3: Agent 完成任务 → PATCH completed + pr_url → completed_at 设置
 * 场景 4: 历史合并回写 → success_metrics 字段包含 merged:true
 * 场景 5: 已 completed 的任务不能被重置为 queued（状态机保护）
 *
 * 运行环境：PR 和夜间 Brain 集成检查（真实 PostgreSQL）
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import pg from 'pg';
import { DB_DEFAULTS } from '../../db-config.js';
import { cleanupRoutedTasks } from '../helpers/routed-task-cleanup.js';

// ─── Mock 外部依赖（不测 AI 调用，只测任务状态机链路）──────────────────────

const readPr = vi.fn();

vi.mock('../../lib/task-completion-pr.js', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    verifyTaskCompletionPr: (task, body, options) =>
      actual.verifyTaskCompletionPr(task, body, { ...options, readPr }),
  };
});

vi.mock('../../tick.js', () => ({
  getTickStatus: vi.fn().mockResolvedValue({ loop_running: true, enabled: true }),
  startTick: vi.fn(),
  stopTick: vi.fn(),
  check48hReport: vi.fn(),
}));

vi.mock('../../circuit-breaker.js', () => ({
  getState: vi.fn(() => ({ state: 'CLOSED', failures: 0 })),
  reset: vi.fn(),
  getAllStates: vi.fn(() => ({})),
}));

vi.mock('../../event-bus.js', () => ({
  ensureEventsTable: vi.fn(),
  queryEvents: vi.fn().mockResolvedValue([]),
  getEventCounts: vi.fn().mockResolvedValue({}),
}));

vi.mock('../../alertness/index.js', () => ({
  getCurrentAlertness: vi.fn().mockReturnValue('normal'),
  setManualOverride: vi.fn(),
  clearManualOverride: vi.fn(),
  ALERTNESS_LEVELS: { NORMAL: 'normal', ELEVATED: 'elevated', HIGH: 'high' },
  LEVEL_NAMES: { normal: 'Normal', elevated: 'Elevated', high: 'High' },
}));

vi.mock('../../dispatch-stats.js', () => ({
  getDispatchStats: vi.fn().mockReturnValue({ total: 0, success: 0, fail: 0 }),
}));

vi.mock('../../task-cleanup.js', () => ({
  getCleanupStats: vi.fn().mockReturnValue({ cleaned: 0 }),
  runTaskCleanup: vi.fn().mockResolvedValue({ cleaned: 0 }),
  getCleanupAuditLog: vi.fn().mockReturnValue([]),
}));

vi.mock('../../proposal.js', () => ({
  createProposal: vi.fn(),
  approveProposal: vi.fn(),
  rollbackProposal: vi.fn(),
  rejectProposal: vi.fn(),
  getProposal: vi.fn(),
  listProposals: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../domain-detector.js', () => ({
  detectDomain: vi.fn(() => ({ domain: 'agent_ops' })),
}));

vi.mock('../../quarantine.js', () => ({
  classifyFailure: vi.fn(() => 'unknown'),
  FAILURE_CLASS: {
    NETWORK: 'network',
    RATE_LIMIT: 'rate_limit',
    BILLING_CAP: 'billing_cap',
    AUTH: 'auth',
    RESOURCE: 'resource',
  },
}));

vi.mock('../../task-updater.js', () => ({
  blockTask: vi.fn(),
}));

// ─── 真实 DB 连接（用于直接验证写入）────────────────────────────────────────

const testPool = new pg.Pool({ ...DB_DEFAULTS, max: 3 });
const insertedTaskIds = [];

// ─── Express App 工厂 ────────────────────────────────────────────────────────

async function makeApp() {
  const app = express();
  app.use(express.json());
  const taskRouter = await import('../../routes/task-tasks.js').then(m => m.default);
  app.use('/api/brain/tasks', taskRouter);
  return app;
}

// ─── 测试套件 ────────────────────────────────────────────────────────────────

describe('Agent Lifecycle — queued → in_progress → completed（真实 PostgreSQL）', () => {
  let app;
  let taskId;

  beforeAll(async () => {
    app = await makeApp();
  }, 20000);

  afterAll(async () => {
    if (insertedTaskIds.length > 0) {
      await cleanupRoutedTasks(testPool, insertedTaskIds);
    }
    await testPool.end();
  });

  // ── 场景 1: 任务创建 → queued ──────────────────────────────────────────────

  it('场景1: POST /api/brain/tasks — 创建任务，状态为 queued，DB 持久化', async () => {
    const res = await request(app)
      .post('/api/brain/tasks')
      .send({
        title: '[agent-lifecycle-test] e2e smoke task',
        description: 'CI 集成检查自动创建，测试后清理',
        task_type: 'research',
        priority: 'P2',
        trigger_source: 'api',
      })
      .expect(201);

    expect(res.body).toHaveProperty('id');
    expect(res.body.status).toBe('queued');

    taskId = res.body.id;
    insertedTaskIds.push(taskId);

    // 直查 DB 确认持久化
    const dbRes = await testPool.query('SELECT status FROM tasks WHERE id = $1', [taskId]);
    expect(dbRes.rows).toHaveLength(1);
    expect(dbRes.rows[0].status).toBe('queued');
  });

  // ── 场景 2: Agent 拾取 → in_progress ──────────────────────────────────────

  it('场景2: PATCH in_progress — 模拟 agent 拾取任务，DB started_at 设置', async () => {
    expect(taskId).toBeDefined();

    const res = await request(app)
      .patch(`/api/brain/tasks/${taskId}`)
      .send({ status: 'in_progress' })
      .expect(200);

    expect(res.body.status).toBe('in_progress');

    // DB 直查验证 started_at 已设置
    const dbRes = await testPool.query(
      'SELECT status, started_at FROM tasks WHERE id = $1',
      [taskId]
    );
    expect(dbRes.rows[0].status).toBe('in_progress');
    expect(dbRes.rows[0].started_at).toBeInstanceOf(Date);
  });

  // ── 场景 3: 任务完成 → completed + pr_url ─────────────────────────────────

  it('场景3: 本地已有合并记录时，GitHub 返回 OPEN 拒绝完成，MERGED 允许完成', async () => {
    expect(taskId).toBeDefined();

    const prUrl = 'https://github.com/perfectuser21/cecelia/pull/9999';

    const complete = () => request(app)
      .patch(`/api/brain/tasks/${taskId}`)
      .send({ status: 'completed', pr_url: prUrl, result: { merged: true, pr_url: prUrl } });

    await testPool.query('UPDATE tasks SET pr_url=$1, pr_merged_at=NOW() WHERE id=$2', [prUrl, taskId]);
    readPr.mockResolvedValueOnce({ url: prUrl, state: 'OPEN' });
    const rejected = await complete().expect(422);
    expect(rejected.body.code).toBe('PR_NOT_MERGED');
    const pending = await testPool.query('SELECT status, completed_at FROM tasks WHERE id=$1', [taskId]);
    expect(pending.rows[0]).toEqual({ status: 'in_progress', completed_at: null });

    readPr.mockResolvedValueOnce({ url: prUrl, state: 'MERGED', mergedAt: new Date().toISOString() });
    const res = await complete().expect(200);
    expect(readPr).toHaveBeenLastCalledWith(prUrl);
    expect(res.body.status).toBe('completed');

    // DB 直查验证状态持久化
    const dbRes = await testPool.query(
      'SELECT status, completed_at, pr_url FROM tasks WHERE id = $1',
      [taskId]
    );
    expect(dbRes.rows[0].status).toBe('completed');
    expect(dbRes.rows[0].pr_url).toBe(prUrl);
    expect(dbRes.rows[0].completed_at).toBeInstanceOf(Date);
  });

  // ── 场景 4: 重复查询 — GET 返回最终状态 ───────────────────────────────────

  it('场景4: GET /api/brain/tasks/:id — 完成后仍可查询，状态为 completed', async () => {
    expect(taskId).toBeDefined();

    const res = await request(app)
      .get(`/api/brain/tasks/${taskId}`)
      .expect(200);

    expect(res.body.status).toBe('completed');
    expect(res.body.id).toBe(taskId);
    expect(res.body.success_metrics).toMatchObject({ merged: true, pr_url: res.body.pr_url });
  });

  // ── 场景 5: 状态机保护 — completed 不能回退 ───────────────────────────────

  it('场景5: 已完成任务退回 queued 返回 409，DB 保持 completed', async () => {
    await request(app)
      .patch(`/api/brain/tasks/${taskId}`)
      .send({ status: 'queued' })
      .expect(409);

    const dbRes = await testPool.query('SELECT status FROM tasks WHERE id = $1', [taskId]);
    expect(dbRes.rows[0].status).toBe('completed');
  });
});
