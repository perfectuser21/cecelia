import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { it, expect, vi } from 'vitest';
import { stepSha256 } from '../../../scripts/sync-steps-from-workspace.mjs';
import { directFixture } from '../../lib/__tests__/direct-proof-fixture.js';
import { reconcileVerifiedMerge } from '../../lib/verified-merge-reconciliation.js';
import { verifyCodingDelivery } from '../../lib/coding-delivery-readback.js';
import { finalizeTask } from '../../lib/task-terminal.js';
import grants from '../../lib/blocked-merge-grants.json';
import { route, seedSource } from './direct-coding-fixture.js';

it('原单仅在真实路由、租约、决策、候选和运行证明一致时原子交付一次', async () => {
  const schema = 'recovery_' + randomUUID().replaceAll('-', '');
  const pool = new pg.Pool({ database: 'cecelia_scratch', host: process.env.DB_HOST || '/tmp',
    user: process.env.DB_USER || process.env.USER, password: process.env.DB_PASSWORD || '',
    options: '-c search_path=' + schema });
  const { task, history } = directFixture();
  const grant = structuredClone(grants[task.id]);
  const { direct } = grant;
  const candidate = task.result.ship_candidate;
  candidate.branch = direct.branch;
  const payload = authority => {
    const row = route(grant, authority);
    return { ...task.payload, ...row.evidence, routing_receipt_id: row.id,
      headed_manual: 'true', orchestrator: 'headed-session', requested_task_type: 'dev' };
  };
  const originalPayload = payload(false);
  grant.snapshot = stepSha256([task.id, task.description, originalPayload, task.result]);
  for (const key of ['authority_id','epoch','owner_sha256','thread_id','supervisor_pid']) history[key] = grant[key];
  const pr = { url: candidate.pr_url, headRefOid: candidate.head_sha, state: 'MERGED',
    mergedAt: '2026-12-24T14:41:58Z', mergeCommit: { oid: direct.merge_sha },
    headRefName: direct.branch, isCrossRepository: false, baseRefName: 'main' };
  const read = async args => {
    if (args[0] === 'pr') return [{ name: 'required', bucket: 'pass' }];
    if (args[1].includes('/compare/')) return { status: 'ahead', ancestor: direct.merge_sha };
    if (args[1].includes('/commits/')) return { base: grant.base_sha };
    return 'main';
  };
  const runtime = { ...history.deployment, director_sha: 'c'.repeat(40) };
  const terminalHook = vi.fn();
  const recover = (opts = {}) => reconcileVerifiedMerge({ pool, taskId: task.id, historyGrant: grant, history,
    readPr: async () => pr, verifyDelivery: (t,p) => verifyCodingDelivery(t,p,read),
    verifyRuntime: async () => runtime, terminalHook, ...opts });
  await pool.query('CREATE SCHEMA ' + schema);
  try {
    await pool.query(`CREATE TABLE tasks (
      id uuid PRIMARY KEY, project_id uuid, parent_task_id uuid, area_id uuid, trigger_source text DEFAULT 'manual',
      task_type text DEFAULT 'dev', executor_kind text DEFAULT 'headed-session', description text, title text,
      status text, updated_at timestamptz, completed_at timestamptz, claimed_by text, claimed_at timestamptz,
      payload jsonb, result jsonb, pr_url text, pr_status text, pr_merged_at timestamptz, blocked_reason text,
      blocked_detail jsonb, blocked_at timestamptz, reviewed_by text, review_status text DEFAULT 'pending', blocked_until timestamptz);
      CREATE TABLE task_events (task_id uuid,event_type text,payload jsonb,created_at timestamptz)`);
    await seedSource(pool, grant);
    await pool.query(`INSERT INTO tasks(id,project_id,status,payload,result,description,claimed_at,claimed_by)
      VALUES ($1,$2,'queued',$3,$4,$5,NULL,NULL),($6,$2,'in_progress',$7,$8,'授权',$9,'interactive-dev-skill')`,
    [task.id, task.project_id, originalPayload, task.result, task.description, grant.authority_id, payload(true),
      { coding_pathway_selection: task.result.coding_pathway_selection }, grant.authority_epoch]);
    await expect(recover({ history: undefined })).rejects.toThrow('INELIGIBLE');
    await expect(recover({ history: { ...history, runtime: 'other' } })).rejects.toThrow('HOST_UNVERIFIED');
    await expect(recover({ readPr: async () => ({ ...pr, headRefOid: 'd'.repeat(40) }) })).rejects.toThrow('GITHUB_MISMATCH');
    await expect(recover({ verifyRuntime: async () => ({ ...runtime, deployment_id: randomUUID() }) })).rejects.toThrow('RELEASE_UNVERIFIED');
    await pool.query("UPDATE decisions SET status='revoked'");
    await expect(recover()).rejects.toThrow('SOURCE_INVALID');
    await pool.query("UPDATE decisions SET status='active'");
    await pool.query("UPDATE task_leases SET released_at=NULL WHERE task_id=$1", [task.id]);
    await expect(recover()).rejects.toThrow('LEASE_INVALID');
    await pool.query("UPDATE task_leases SET released_at=now() WHERE task_id=$1", [task.id]);
    const merge = { prUrl: candidate.pr_url, headSha: candidate.head_sha };
    await expect(finalizeTask(pool, task.id, 'completed', { codingMergeProof: { ...merge, recovery: task } }))
      .rejects.toThrow('AUTHORITY_INVALID');
    await expect(recover({ verifyRuntime: async () => {
      await expect(recover()).rejects.toThrow('VERIFIED_MERGE_ACTIVE_EXECUTION');
      return runtime;
    } })).resolves.toMatchObject({ status: 'completed', replay: false });
    await expect(recover()).resolves.toMatchObject({ replay: true });
    const { rows: [stored] } = await pool.query('SELECT * FROM tasks WHERE id=$1', [task.id]);
    expect(stored).toMatchObject({ status: 'completed', claimed_by: null, result: {
      handoff: { verdict: 'PASS', next_steps: [] }, ship_terminal: { pending_criteria: [] },
      verified_merge_reconciliation: { previous_terminal: task.result.ship_terminal, direct: runtime },
    } });
    expect(stored.result).not.toHaveProperty('director_delivery');
    expect(terminalHook).toHaveBeenCalledTimes(1);
    expect((await pool.query("SELECT * FROM task_events WHERE event_type='verified_merge_reconciled'")).rowCount).toBe(1);
  } finally {
    await pool.query('DROP SCHEMA ' + schema + ' CASCADE');
    await pool.end();
  }
});
