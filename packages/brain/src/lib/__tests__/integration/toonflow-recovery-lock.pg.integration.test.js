import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DB_DEFAULTS } from '../../../db-config.js';
import { withUnreservedToonflowRecovery } from '../../toonflow-recovery-lock.js';

const schema = `toonflow_recovery_${randomUUID().replaceAll('-', '')}`;
const kind = 'toonflow_shipping_recovery_reservation';
let admin;
let pool;

beforeAll(async () => {
  if (DB_DEFAULTS.database === 'cecelia') throw Error('禁止测试连接生产');
  admin = new pg.Client(DB_DEFAULTS);
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  pool = new pg.Pool({ ...DB_DEFAULTS, max: 5, options: `-c search_path=${schema} -c statement_timeout=4000` });
  await pool.query(`CREATE TABLE tasks (
    id uuid PRIMARY KEY, status text, task_type text, executor_kind text, claimed_by text, payload jsonb, result jsonb
  ); CREATE TABLE decisions(id uuid PRIMARY KEY); CREATE TABLE schema_version(version text PRIMARY KEY, description text);`);
  for (const name of ['059_task_runs.sql', '315_action_receipts_and_decision_review.sql']) {
    await pool.query(await readFile(new URL(`../../../../migrations/${name}`, import.meta.url), 'utf8'));
  }
});

afterAll(async () => {
  await pool?.end();
  if (pool) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin?.end();
});

async function fixture({ runStatus = 'failed', taskStatus = 'failed', endedAt = new Date() } = {}) {
  const task = randomUUID(), run = randomUUID();
  const payload = { current_run_id: run, repo: 'zenithjoy-toonflow', work_kind: 'coding_mutation',
    base_repo: 'perfectuser21/zenithjoy-toonflow', base_ref: 'refs/heads/master', base_sha: 'a'.repeat(40),
    branch: 'cp-recovery-fixture', map_scope: ['toonflow_managed_coding'] };
  await pool.query("INSERT INTO tasks(id,status,task_type,executor_kind,claimed_by,payload) VALUES ($1,$2,'codex_dev','external-worker',NULL,$3)", [task, taskStatus, payload]);
  await pool.query('INSERT INTO task_runs(task_id,run_id,status,ended_at) VALUES ($1,$2,$3,$4)', [task, run, runStatus, endedAt]);
  return { task_id: task, run_id: run };
}

async function receipts(task) {
  return (await pool.query('SELECT * FROM action_receipts WHERE action_id=$1 AND kind=$2', [task, kind])).rows;
}

async function reserveFixtureOnly(client, request) {
  await client.query('INSERT INTO action_receipts(action_id,kind,evidence) VALUES ($1,$2,$3)', [
    request.task_id, kind, { old_run_id: request.run_id },
  ]);
}

describe('Toonflow 恢复的 PostgreSQL 行锁', () => {
  it('原任务与旧运行同时锁住；并发一次占位，提交后拒绝重放', async () => {
    const request = await fixture(), unrelated = await fixture();
    const duplicate = vi.fn();
    const result = await withUnreservedToonflowRecovery(pool, request, async ({ client, task, oldRun }) => {
      expect(task.id).toBe(request.task_id);
      expect(oldRun.run_id).toBe(request.run_id);
      await expect(pool.query("UPDATE tasks SET status='completed' WHERE id=$1", [unrelated.task_id])).resolves.toMatchObject({ rowCount: 1 });
      const observer = await pool.connect();
      try {
        await observer.query("SET lock_timeout='100ms'");
        await expect(observer.query('UPDATE tasks SET status=status WHERE id=$1', [request.task_id])).rejects.toMatchObject({ code: '55P03' });
        await expect(observer.query('UPDATE task_runs SET status=status WHERE run_id=$1', [request.run_id])).rejects.toMatchObject({ code: '55P03' });
      } finally {
        await observer.query('RESET lock_timeout');
        observer.release();
      }
      await expect(withUnreservedToonflowRecovery(pool, { ...request, next_head: 'e'.repeat(40) }, duplicate))
        .resolves.toEqual({ status: 'blocked', code: 'TOONFLOW_RECOVERY_BUSY' });
      await reserveFixtureOnly(client, request);
      return 'probe';
    });
    expect(result).toBe('probe');
    await expect(withUnreservedToonflowRecovery(pool, request, duplicate)).resolves.toEqual({ status: 'blocked', code: 'TOONFLOW_RECOVERY_ALREADY_RESERVED' });
    expect(duplicate).not.toHaveBeenCalled();
    expect(await receipts(request.task_id)).toHaveLength(1);
    await expect(pool.query('SELECT status FROM tasks WHERE id=$1', [request.task_id])).resolves.toMatchObject({ rows: [{ status: 'failed' }] });
    await expect(pool.query('SELECT status FROM task_runs WHERE run_id=$1', [request.run_id])).resolves.toMatchObject({ rows: [{ status: 'failed' }] });
  });

  it('旧运行锁被占时立即返回并释放已取得的任务锁', async () => {
    const request = await fixture();
    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM task_runs WHERE run_id=$1 FOR UPDATE', [request.run_id]);
      const callback = vi.fn();
      await expect(withUnreservedToonflowRecovery(pool, request, callback))
        .resolves.toEqual({ status: 'blocked', code: 'TOONFLOW_RECOVERY_BUSY' });
      expect(callback).not.toHaveBeenCalled();
      await expect(blocker.query('SELECT 1 FROM tasks WHERE id=$1 FOR UPDATE NOWAIT', [request.task_id]))
        .resolves.toMatchObject({ rowCount: 1 });
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  });

  it('回滚释放两把锁，回滚占位不可重放为已提交', async () => {
    const request = await fixture();
    await expect(withUnreservedToonflowRecovery(pool, request, async ({ client }) => {
      await reserveFixtureOnly(client, request);
      throw Error('fixture rollback');
    })).rejects.toThrow('fixture rollback');
    expect(await receipts(request.task_id)).toHaveLength(0);
    await expect(withUnreservedToonflowRecovery(pool, request, async () => 'retry')).resolves.toBe('retry');
  });

  it('拒绝其他任务的 run、未退出 run、已离开失败状态的任务', async () => {
    const request = await fixture(), other = await fixture(), terminal = await fixture();
    await pool.query('UPDATE tasks SET result=$2 WHERE id=$1', [terminal.task_id, { ship_terminal: {} }]);
    const callback = vi.fn();
    for (const invalid of [{ ...request, run_id: other.run_id },
      await fixture({ runStatus: 'running' }), await fixture({ taskStatus: 'completed' }),
      await fixture({ endedAt: 'infinity' }), terminal]) {
      await expect(withUnreservedToonflowRecovery(pool, invalid, callback)).resolves.toEqual({ status: 'blocked', code: 'TOONFLOW_RECOVERY_DB_IDENTITY_CHANGED' });
    }
    expect(callback).not.toHaveBeenCalled();
  });
});
