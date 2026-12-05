import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const actionDatabase = vi.hoisted(() => ({ pool: null }));
vi.mock('../../db.js', () => ({ default: {
  query: (...args) => actionDatabase.pool.query(...args),
  connect: () => actionDatabase.pool.connect(),
} }));
vi.mock('../../task-updater.js', () => ({ broadcastTaskState: vi.fn(async () => {}) }));

import { DB_DEFAULTS } from '../../db-config.js';
import {
  HAS_ANY_RUN_SQL,
  reanchorReceiptIfEmptyBranch,
} from '../../orchestrator/preflight/base-sha-reanchor.js';
import { prepareQueuedToonflowCandidate } from '../../lib/toonflow-queued-base.js';
const transport = vi.hoisted(() => ({ calls: [] }));
vi.mock('../../runtime-safety.js', async original => ({ ...await original(), assertExternalExecutionAllowed: () => {} }));
vi.mock('../../execution-directory/coding-worker.js', async original => ({
  ...await original(),
  dispatchCodingLaunch: async ({ task, runId, beforeStart }) => {
    await beforeStart();
    transport.calls.push({ taskId: task.id, runId });
    return { account_id: 'integration-test-only' };
  },
}));
import { seedOwnedActiveV2Run } from './helpers/controller-authority-fixture.js';
import { seedRoutedDevelopmentTask } from './helpers/routed-development-fixture.js';

const { Pool } = pg;
const BRAIN_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
// routed-development-fixture 种的收据锚在 'a'*40；地图 revision 用 'b'*40 制造可快进的落差。
const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
let adminPool;
let pool;
let databaseName;

function quoteIdentifier(value) {
  if (!/^reanchor_[a-z0-9_]+$/.test(value)) throw new Error('unsafe database name');
  return `"${value}"`;
}

function freshMap(revision = NEW) {
  return {
    projection_run_id: null,
    freshness: {
      status: 'fresh',
      repos: { cecelia: { status: 'fresh', source_revision: revision } },
    },
  };
}

function seedTask() {
  // helper 只把 base_sha 写进收据 evidence；生产的 createRoutedTask 会同时投影进 payload，
  // 补上它才验得了「快进前后 payload.base_sha 怎么动」。
  return seedRoutedDevelopmentTask(pool, {
    titlePrefix: 'reanchor', mapScope: ['F1'], payload: { base_sha: OLD },
  });
}

// 接班收据的复制式直插：绕过模块，只动 DB，用来验触发器/唯一键本身。
const CLONE_SUCCESSOR_SQL = `
  INSERT INTO work_routing_receipts(
    id,task_id,source,source_id,work_kind,change_kind,pipeline,
    canonical_task_type,default_execution_profile,execution_profile_override,
    repo,map_scope,impact_contract_required,orchestrator,router_version,
    route_reason,evidence,map_scope_validation_version,direct_contract_seed,
    supersedes_receipt_id,anchor_generation
  ) SELECT gen_random_uuid(),task_id,source,source_id,work_kind,change_kind,pipeline,
    canonical_task_type,default_execution_profile,execution_profile_override,
    repo,map_scope,impact_contract_required,orchestrator,router_version,
    route_reason,evidence,map_scope_validation_version,direct_contract_seed,
    id,$2 FROM work_routing_receipts WHERE id=$1
  RETURNING id`;

async function loadLocked(client, taskId, receiptId) {
  const { rows: taskRows } = await client.query(
    'SELECT id, task_type, status, payload, metadata FROM tasks WHERE id=$1 FOR UPDATE',
    [taskId],
  );
  const { rows: receiptRows } = await client.query(
    `SELECT receipt.*,
            EXISTS (
              SELECT 1 FROM work_routing_receipts s WHERE s.supersedes_receipt_id = receipt.id
            ) AS superseded,
            -- 故意恒为 false：生产 loader 查到 v2 run 会让模块在这一列上先行短路，
            -- 那条路径永远盖不到模块自己的 initiative_runs EXISTS 探测。置 false 才能
            -- 把 needs_rebase 的判定压到真 DB 查询上（用例 4 验的就是它）。
            false AS has_v2_run
       FROM work_routing_receipts receipt WHERE receipt.id=$1`,
    [receiptId],
  );
  return { task: taskRows[0], receipt: receiptRows[0] };
}

beforeAll(async () => {
  databaseName = `reanchor_${process.pid}_${randomUUID().replaceAll('-', '')}`;
  adminPool = new Pool({ ...DB_DEFAULTS, database: 'postgres', max: 1 });
  await adminPool.query(`CREATE DATABASE ${quoteIdentifier(databaseName)}`);
  execFileSync(process.execPath, ['src/migrate.js'], {
    cwd: BRAIN_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DB_HOST: DB_DEFAULTS.host,
      DB_PORT: String(DB_DEFAULTS.port),
      DB_USER: DB_DEFAULTS.user,
      DB_PASSWORD: DB_DEFAULTS.password,
      DB_NAME: databaseName,
    },
    stdio: 'pipe',
  });
  pool = new Pool({ ...DB_DEFAULTS, database: databaseName, max: 4 });
}, 120_000);

afterAll(async () => {
  if (pool) await pool.end();
  if (adminPool && databaseName) {
    await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(databaseName)}`);
  }
  if (adminPool) await adminPool.end();
}, 30_000);

async function seedQueuedToonflow(evidence = {}) {
  const taskId = randomUUID(), receiptId = randomUUID();
  const branch = `cp-toonflow-queued-${taskId.slice(0, 8)}`;
  const baseRef = 'refs/heads/master', scope = ['toonflow_managed_coding'];
  const payload = { repo: 'zenithjoy-toonflow', base_repo: 'perfectuser21/zenithjoy-toonflow', base_ref: baseRef,
    branch, base_sha: OLD, map_scope: scope, routing_receipt_id: receiptId, change_kind: 'bugfix',
    work_kind: 'coding_mutation', orchestrator: 'codex-bridge', impact_contract_required: false,
    default_execution_profile: 'hotfix-v1' };
  await pool.query(`INSERT INTO tasks (id,title,status,priority,task_type,trigger_source,payload)
    VALUES ($1, $2, 'queued', 'P1', 'codex_dev', 'api', $3)`, [taskId, branch, payload]);
  await pool.query(`INSERT INTO work_routing_receipts (
    id,task_id,source,source_id,work_kind,change_kind,pipeline,canonical_task_type,default_execution_profile,
    repo,map_scope,impact_contract_required,orchestrator,router_version,route_reason,evidence,map_scope_validation_version,direct_contract_seed
  ) VALUES ($1,$2,'api',$3,'coding_mutation','bugfix','agent_development','codex_dev','hotfix-v1',
    'zenithjoy-toonflow',$4,false,'codex-bridge','work-router-v1','fixture',$5,'active-business-node-v1',$6)`,
  [receiptId, taskId, taskId, JSON.stringify(scope), { base_ref: baseRef, base_sha: OLD, branch, ...evidence },
    { contract_version: 'direct-profile-contract-seed/v1', title: 'fixture', objective: 'fixture',
      execution_profile: 'hotfix-v1' }]);
  return { taskId, receiptId, payload, branch };
}

it('仅 GitHub 证明 Toonflow master 合法快进时，原排队任务和原分支取得续器', async () => {
  const { taskId, receiptId, branch } = await seedQueuedToonflow();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { task, receipt } = await loadLocked(client, taskId, receiptId);
    const successor = await reanchorReceiptIfEmptyBranch(client, {
      task, receipt, verifiedToonflowMaster: { previous: OLD, current: NEW },
    });
    expect(successor).toMatchObject({ task_id: taskId, supersedes_receipt_id: receiptId, anchor_generation: 2,
      base_sha: NEW, evidence: { branch, prev_base_sha: OLD, reanchor_reason: 'github_master_advanced' } });
    const { rows: [after] } = await client.query('SELECT status, payload FROM tasks WHERE id=$1', [taskId]);
    expect(after).toMatchObject({ status: 'queued', payload: { branch, base_sha: NEW, routing_receipt_id: successor.id } });
    expect((await client.query('SELECT 1 FROM task_events WHERE task_id=$1 AND event_type=$2',
      [taskId, 'base_sha_reanchored'])).rowCount).toBe(1);
    await client.query('COMMIT');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

function fakeToonflowGitHub(branch, scenario, onCompare = async () => {}) {
  const root = '/repos/perfectuser21/zenithjoy-toonflow';
  const reads = [];
  let masterReads = 0, branchReads = 0, pullReads = 0;
  const fetchFn = async (url, options) => {
    const target = new URL(url);
    expect(target.origin).toBe('https://api.github.com');
    expect(options.redirect).toBe('error');
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(options.headers.Authorization).toBe('Bearer fixture');
    const path = target.pathname.slice(root.length);
    expect(target.pathname.startsWith(root)).toBe(true);
    reads.push(path);
    if (path === '/git/ref/heads/master') {
      masterReads++;
      const sha = scenario === 'already-current' ? OLD : scenario === 'master-drift' && masterReads === 2 ? 'c'.repeat(40) : NEW;
      return Response.json({ ref: 'refs/heads/master', object: { type: 'commit', sha } });
    }
    if (path === '') return Response.json({ id: 1454083484, full_name: 'perfectuser21/zenithjoy-toonflow', default_branch: 'master' });
    if (path === `/compare/${OLD}...${NEW}`) {
      await onCompare();
      return Response.json({ status: 'ahead', ahead_by: 1, behind_by: 0,
        base_commit: { sha: OLD }, merge_base_commit: { sha: scenario === 'unrelated' ? 'd'.repeat(40) : OLD } });
    }
    if (path === `/git/ref/heads/${branch}`) {
      branchReads++;
      if (scenario === 'branch-exists' || (scenario === 'branch-drift' && branchReads === 2)) return Response.json({});
      return new Response(null, { status: scenario === 'forbidden' ? 403 : 404 });
    }
    if (path === '/pulls') {
      expect(target.searchParams.get('state')).toBe('all');
      expect(target.searchParams.get('head')).toBe(`perfectuser21:${branch}`);
      pullReads++;
      return Response.json(scenario === 'has-pr' || (scenario === 'pr-drift' && pullReads === 2) ? [{}] : []);
    }
    throw new Error('unexpected GitHub request');
  };
  return { reads, options: { fetchFn, resolveToken: async () => 'fixture' } };
}

const queueCandidate = task => ({ id: task.taskId, task_type: 'codex_dev', payload: task.payload });

async function storedQueueAnchor(task) {
  const { rows: [row] } = await pool.query(`SELECT payload, status, claimed_by,
    (SELECT count(*)::int FROM work_routing_receipts WHERE task_id=$1) AS receipts,
    (SELECT count(*)::int FROM task_events WHERE task_id=$1 AND event_type='base_sha_reanchored') AS events,
    (SELECT count(*)::int FROM cecelia_events WHERE event_type='work_route_reanchored'
      AND payload->>'task_id'=($1::uuid)::text) AS global_events
    FROM tasks WHERE id=$1`, [task.taskId]);
  return row;
}

it('正式派发预检读 GitHub，返回同一原单的新 payload，已经重锚后不重写接班收据', async () => {
  const task = await seedQueuedToonflow();
  await pool.query('UPDATE tasks SET result=$2 WHERE id=$1',
    [task.taskId, { pilot_continuation: { facts: ['登记沿革'] } }]);
  const upstream = fakeToonflowGitHub(task.branch);
  const result = await prepareQueuedToonflowCandidate(pool, queueCandidate(task), upstream.options);
  expect(result.payload).toMatchObject({ branch: task.branch, base_sha: NEW });
  expect(result.payload.routing_receipt_id).not.toBe(task.receiptId);
  expect(await storedQueueAnchor(task)).toMatchObject({
    payload: result.payload, status: 'queued', receipts: 2, events: 1, global_events: 1, claimed_by: null,
  });
  expect(upstream.reads.filter(path => path === '/git/ref/heads/master')).toHaveLength(2);
  const nextMock = fakeToonflowGitHub(task.branch);
  expect(await prepareQueuedToonflowCandidate(pool, { ...queueCandidate(task), payload: result.payload }, nextMock.options)).toEqual(result);
  expect(nextMock.reads).toEqual(['/git/ref/heads/master']);
});

it.each(['unrelated', 'branch-exists', 'has-pr', 'forbidden', 'master-drift', 'branch-drift', 'pr-drift'])(
  '远端 %s 无法证明原任务未开始，保留原收据和基线', async scenario => {
    const task = await seedQueuedToonflow();
    const upstream = fakeToonflowGitHub(task.branch, scenario);
    const before = await storedQueueAnchor(task);
    expect(await prepareQueuedToonflowCandidate(pool, queueCandidate(task), upstream.options))
      .toEqual({ reason: 'toonflow_queued_base_unconfirmed' });
    expect(await storedQueueAnchor(task)).toEqual(before);
  });

it.each(['run', 'status-history'])('历史 %s 即使已清空当前运行字段，也只保留现有基线', async history => {
  const task = await seedQueuedToonflow();
  if (history === 'run') {
    await pool.query("INSERT INTO task_runs(task_id,run_id,status) VALUES($1,$2,'failed')", [task.taskId, randomUUID()]);
  } else {
    await pool.query('UPDATE tasks SET status_history=$2 WHERE id=$1',
      [task.taskId, JSON.stringify([{ from: 'queued', to: 'in_progress' }, { from: 'in_progress', to: 'queued' }])]);
  }
  const upstream = fakeToonflowGitHub(task.branch);
  const before = await storedQueueAnchor(task);
  expect(await prepareQueuedToonflowCandidate(pool, queueCandidate(task), upstream.options)).toEqual({ payload: task.payload });
  expect(upstream.reads).toEqual([]);
  expect(await storedQueueAnchor(task)).toEqual(before);
});

it('外部证据读取期间其他 actor 已认领，乐观行版本变化使原收据保持不变', async () => {
  const task = await seedQueuedToonflow();
  const upstream = fakeToonflowGitHub(task.branch, null, async () => {
    await pool.query("UPDATE tasks SET claimed_by='other-owner' WHERE id=$1", [task.taskId]);
  });
  expect(await prepareQueuedToonflowCandidate(pool, queueCandidate(task), upstream.options))
    .toEqual({ reason: 'toonflow_queued_candidate_changed' });
  expect(await storedQueueAnchor(task)).toMatchObject({ claimed_by: 'other-owner', receipts: 1, events: 0,
    global_events: 0, payload: task.payload });
});

it('同原收据并发 fast-forward 只生效一次且完整记录事件', async () => {
  const task = await seedQueuedToonflow();
  const upstream = fakeToonflowGitHub(task.branch);
  const outcomes = await Promise.all([1, 2].map(() => prepareQueuedToonflowCandidate(pool, queueCandidate(task), upstream.options)));
  expect(outcomes.filter(result => result.payload?.base_sha === NEW)).toHaveLength(1);
  expect(await storedQueueAnchor(task)).toMatchObject({ receipts: 2, events: 1, global_events: 1 });
});

it('真实 PostgreSQL 拒绝最后一个事件时回滚原任务和已插入的接班收据', async () => {
  const task = await seedQueuedToonflow();
  await pool.query(`ALTER TABLE task_events ADD CONSTRAINT fail_toonflow_event
    CHECK (task_id <> '${task.taskId}'::uuid OR event_type <> 'base_sha_reanchored')`);
  try {
    const upstream = fakeToonflowGitHub(task.branch);
    await expect(prepareQueuedToonflowCandidate(pool, queueCandidate(task), upstream.options)).rejects.toMatchObject({ code: '23514' });
    expect(await storedQueueAnchor(task)).toMatchObject({ receipts: 1, events: 0, global_events: 0, payload: task.payload });
  } finally {
    await pool.query('ALTER TABLE task_events DROP CONSTRAINT fail_toonflow_event');
  }
});

async function claimQueuedToonflow(task, claimer = 'brain-tick-fixture') {
  const { rows: [claim] } = await pool.query(`UPDATE tasks SET claimed_by=$2, claimed_at=NOW()
    WHERE id=$1 AND status='queued' AND claimed_by IS NULL RETURNING claimed_at::text AS stamp`, [task.taskId, claimer]);
  return { claimer, claimStamp: claim.stamp, receiptId: task.receiptId, baseSha: task.payload.base_sha };
}

it('真实 Action 允许已核对普通 Toonflow 原单的专用调度认领状态转换', async () => {
  const task = await seedQueuedToonflow();
  const claim = await claimQueuedToonflow(task);
  actionDatabase.pool = pool;
  const { updateTask } = await import('../../actions.js');
  const request = { task_id: task.taskId, status: 'in_progress' };
  await expect(updateTask(request)).rejects.toMatchObject({ code: 'agent_repo_unsupported' });
  expect(await updateTask(request, { toonflowDispatchClaim: claim })).toMatchObject({
    success: true, task: { id: task.taskId, status: 'in_progress', claimed_by: claim.claimer, payload: task.payload },
  });
  expect(await storedQueueAnchor(task)).toMatchObject({ status: 'in_progress', claimed_by: claim.claimer, receipts: 1 });
});

it.each([
  ['其他执行者', claim => ({ ...claim, claimer: 'different-claimer' })],
  ['旧认领时戳', claim => ({ ...claim, claimStamp: '2020-01-01T00:00:00Z' })],
  ['其他收据', claim => ({ ...claim, receiptId: randomUUID() })],
  ['旧基线', claim => ({ ...claim, baseSha: NEW })],
])('真实 Action 拒绝%s，保留原排队认领', async (_label, change) => {
  const task = await seedQueuedToonflow();
  const claim = await claimQueuedToonflow(task);
  const before = await storedQueueAnchor(task);
  actionDatabase.pool = pool;
  const { updateTask } = await import('../../actions.js');
  const request = { task_id: task.taskId, status: 'in_progress' };
  expect(await updateTask(request, { toonflowDispatchClaim: change(claim) })).toMatchObject({ success: false });
  await expect(updateTask({ ...request, toonflowDispatchClaim: claim })).rejects.toMatchObject({ code: 'agent_repo_unsupported' });
  expect(await storedQueueAnchor(task)).toEqual(before);
});

it('真实 Action 在认领锁内要求正式受管路由，不接受错绑分支或已有原生运行权', async () => {
  const wrongRoute = await seedQueuedToonflow({ branch: 'cp-mismatched-receipt' });
  const wrongClaim = await claimQueuedToonflow(wrongRoute);
  const native = await seedQueuedToonflow();
  const nativeClaim = await claimQueuedToonflow(native);
  await pool.query(`INSERT INTO task_runs(task_id,run_id,status,context)
    VALUES($1,$2,'running','{"source":"native-agent"}')`, [native.taskId, randomUUID()]);
  actionDatabase.pool = pool;
  const { updateTask } = await import('../../actions.js');
  await expect(updateTask({ task_id: wrongRoute.taskId, status: 'in_progress' }, { toonflowDispatchClaim: wrongClaim }))
    .rejects.toMatchObject({ code: 'canvas_source_route_mismatch' });
  await expect(updateTask({ task_id: native.taskId, status: 'in_progress' }, { toonflowDispatchClaim: nativeClaim }))
    .rejects.toThrow('native_agent_control_owned');
  for (const [task, claim] of [[wrongRoute, wrongClaim], [native, nativeClaim]]) {
    expect(await storedQueueAnchor(task)).toMatchObject({ status: 'queued', claimed_by: claim.claimer, receipts: 1 });
  }
});

it('真正 Worker POST 前认领已移交时，真实执行漏斗不落 run 且一次请求都不发', async () => {
  const task = await seedQueuedToonflow();
  const initialClaim = await claimQueuedToonflow(task);
  actionDatabase.pool = pool;
  const { updateTask } = await import('../../actions.js');
  expect((await updateTask({ task_id: task.taskId, status: 'in_progress' },
    { toonflowDispatchClaim: initialClaim })).success).toBe(true);
  const { rows: [started] } = await pool.query('SELECT * FROM tasks WHERE id=$1', [task.taskId]);
  await pool.query("UPDATE tasks SET claimed_by='new-owner',claimed_at=NOW() WHERE id=$1", [task.taskId]);
  transport.calls.length = 0;
  const { triggerCeceliaRun } = await import('../../executor.js');
  const result = await triggerCeceliaRun(started, { toonflowDispatchClaim: initialClaim });
  expect(result).toMatchObject({ success: false, reason: 'toonflow_dispatch_claim_unconfirmed' });
  expect(transport.calls).toEqual([]);
  const { rows: [actual] } = await pool.query('SELECT * FROM tasks WHERE id=$1', [task.taskId]);
  expect(actual).toMatchObject({ status: 'in_progress', claimed_by: 'new-owner', executor_kind: null, payload: task.payload });
});

describe.sequential('base_sha reanchor against real PostgreSQL（任务 d9c405e2）', () => {
  it('同事务 INSERT 接班收据 → UPDATE payload：421 触发器放行，gen=2 且 supersedes 指向旧收据', async () => {
    const { taskId, receiptId } = await seedTask();
    const client = await pool.connect();
    let successor;
    try {
      await client.query('BEGIN');
      const { task, receipt } = await loadLocked(client, taskId, receiptId);
      successor = await reanchorReceiptIfEmptyBranch(client, {
        task, receipt, map: freshMap(), now: new Date(), createdSource: 'headed_development',
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    expect(successor).toMatchObject({
      anchor_generation: 2, supersedes_receipt_id: receiptId, base_sha: NEW,
    });
    const persisted = await pool.query(
      `SELECT r.anchor_generation, r.supersedes_receipt_id, r.evidence, t.payload, t.metadata
         FROM work_routing_receipts r JOIN tasks t ON t.id=r.task_id
        WHERE r.id=$1`,
      [successor.id],
    );
    expect(persisted.rows[0]).toMatchObject({
      anchor_generation: 2,
      supersedes_receipt_id: receiptId,
      evidence: expect.objectContaining({
        base_sha: NEW, prev_base_sha: OLD, branch: expect.stringMatching(/^cp-reanchor-/),
      }),
      payload: expect.objectContaining({ routing_receipt_id: successor.id, base_sha: NEW }),
      metadata: expect.objectContaining({ base_sha_fastforward_count: 1 }),
    });
    const taskEvents = await pool.query(
      "SELECT event_type FROM task_events WHERE task_id=$1 AND event_type='base_sha_reanchored'",
      [taskId],
    );
    expect(taskEvents.rowCount).toBe(1);
    const busEvents = await pool.query(
      `SELECT source, payload FROM cecelia_events
        WHERE event_type='work_route_reanchored' AND payload->>'task_id'=$1::text`,
      [taskId],
    );
    expect(busEvents.rowCount).toBe(1);
    expect(busEvents.rows[0].source).toBe('work-router');
    expect(busEvents.rows[0].payload).toMatchObject({
      old_receipt_id: receiptId, new_receipt_id: successor.id, new_base_sha: NEW,
    });
  });

  it('只 INSERT 接班收据不同步 payload → 421 触发器把该任务的 payload 写入全部拒掉', async () => {
    const { taskId, receiptId } = await seedTask();
    // 对照组：接班收据还没插，投影与唯一收据一致，同样的写法必须过 421。
    const before = await pool.query(
      "UPDATE tasks SET payload = payload || '{\"probe\":0}'::jsonb WHERE id=$1",
      [taskId],
    );
    expect(before.rowCount).toBe(1);

    const successor = await pool.query(CLONE_SUCCESSOR_SQL, [receiptId, 2]);
    const successorId = successor.rows[0].id;
    // 投影仍指向旧收据：421 按「最新收据」比对 routing_receipt_id，任何 payload 写入都被拒。
    await expect(pool.query(
      "UPDATE tasks SET payload = payload || '{\"probe\":1}'::jsonb WHERE id=$1",
      [taskId],
    )).rejects.toMatchObject({
      message: expect.stringContaining('work_routing_task_projection_immutable'),
    });
    const still = await pool.query(
      `SELECT payload->>'routing_receipt_id' AS rid, payload->>'base_sha' AS base_sha,
              payload->>'probe' AS probe
         FROM tasks WHERE id=$1`,
      [taskId],
    );
    expect(still.rows[0]).toEqual({ rid: receiptId, base_sha: OLD, probe: '0' });
    // 把投影对齐到接班收据（模块在同事务里做的那一步）后，同样的写入立刻放行。
    await pool.query(
      'UPDATE tasks SET payload = payload || $2::jsonb WHERE id=$1',
      [taskId, JSON.stringify({ routing_receipt_id: successorId, base_sha: NEW, probe: 1 })],
    );
    const aligned = await pool.query(
      "SELECT payload->>'routing_receipt_id' AS rid FROM tasks WHERE id=$1",
      [taskId],
    );
    expect(aligned.rows[0].rid).toBe(successorId);
  });

  it('同一旧收据二次接班 → 465 唯一键 23505；模块入口先以 receipt_superseded 拒绝', async () => {
    const { taskId, receiptId } = await seedTask();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const first = await loadLocked(client, taskId, receiptId);
      await reanchorReceiptIfEmptyBranch(client, {
        task: first.task, receipt: first.receipt, map: freshMap(), now: new Date(),
      });
      await client.query('COMMIT');
      await client.query('BEGIN');
      const again = await loadLocked(client, taskId, receiptId);
      expect(again.receipt.superseded).toBe(true);
      await expect(reanchorReceiptIfEmptyBranch(client, {
        task: again.task, receipt: again.receipt, map: freshMap('c'.repeat(40)), now: new Date(),
      })).rejects.toMatchObject({ code: 'receipt_superseded' });
    } finally {
      // 事务可能已被 abort：不 ROLLBACK 就把坏连接还回池子，后续用例全被 25P02 连坐。
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
    // gen=3 在四列键 (source,source_id,router_version,anchor_generation) 上还是空位，
    // 撞的是 465 的 supersedes 唯一键——同一张旧收据只许被接班一次，分叉链插不进来。
    await expect(pool.query(CLONE_SUCCESSOR_SQL, [receiptId, 3])).rejects.toMatchObject({
      code: '23505',
      constraint: 'work_routing_receipts_supersedes_unique',
    });
  });

  it('已有 initiative_runs → needs_rebase 且零写库', async () => {
    const { taskId, receiptId, initiativeId } = await seedTask();
    await seedOwnedActiveV2Run(pool, { taskId, initiativeId });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { task, receipt } = await loadLocked(client, taskId, receiptId);
      await expect(reanchorReceiptIfEmptyBranch(client, {
        task, receipt, map: freshMap(), now: new Date(),
      })).rejects.toMatchObject({ code: 'needs_rebase' });
      // 「零写库」必须在同一事务内、ROLLBACK 之前查：等回滚完再数，数的是回滚后的库，
      // 那样连「先写了再被回滚掉」都看不出来，断言等于白给。
      const inTx = await client.query(
        `SELECT
           (SELECT COUNT(*)::int FROM work_routing_receipts WHERE task_id=$1) AS receipts,
           (SELECT COUNT(*)::int FROM task_events
             WHERE task_id=$1 AND event_type='base_sha_reanchored') AS task_events,
           (SELECT COUNT(*)::int FROM cecelia_events
             WHERE event_type='work_route_reanchored' AND payload->>'task_id'=$1::text) AS bus_events`,
        [taskId],
      );
      expect(inTx.rows[0]).toEqual({ receipts: 1, task_events: 0, bus_events: 0 });
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  });

  it('initiative_runs 产出探测两侧都走索引（465 idx_initiative_runs_current_task / 238 idx_initiative_runs_initiative）', async () => {
    // 空表规划器必选 Seq Scan（一页扫完最便宜），先灌占位行 + ANALYZE 才谈得上"走没走索引"。
    // 377 的 INSERT 触发器每行取两把 advisory xact lock，整批一条语句会撞
    // max_locks_per_transaction，故按 200 行一语句（= 一事务）分批灌。
    for (let batch = 0; batch < 10; batch += 1) {
      await pool.query(
        `INSERT INTO initiative_runs(id,initiative_id,phase,orchestrator_version)
         SELECT gen_random_uuid(),gen_random_uuid(),'planning','v1'
           FROM generate_series(1,200)`,
      );
    }
    await pool.query('ANALYZE initiative_runs');
    // 直接拼模块导出的 SQL 真身：验的计划与跑的查询是同一份文本。
    const plan = await pool.query(
      `EXPLAIN (FORMAT JSON) ${HAS_ANY_RUN_SQL}`,
      [randomUUID()],
    );
    const text = JSON.stringify(plan.rows[0]['QUERY PLAN']);
    expect(text).toContain('idx_initiative_runs_current_task');
    expect(text).toContain('idx_initiative_runs_initiative');
    expect(text).not.toContain('"Seq Scan"');
  });
});
