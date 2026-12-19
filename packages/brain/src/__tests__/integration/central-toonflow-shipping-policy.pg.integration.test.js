import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import pool from '../../db.js';
import { evaluateToonflowShippingPolicy } from '../../lib/central-toonflow-shipping-policy.js';
import { verifyDebt02Scratch } from '../helpers/debt-02-scratch.js';

it('从实际任务和活跃执行账区分 cutoff 前、恰好 cutoff 和终态', async () => {
  await verifyDebt02Scratch(pool);
  const db = await pool.connect();
  const repo = 'perfectuser21/zenithjoy-toonflow', branch = 'cp-policy-boundary';
  const base = 'a'.repeat(40), head = 'b'.repeat(40), pr = 16;
  const candidate = { repo, head, base, pr, url: `https://github.com/${repo}/pull/${pr}` };
  const cutoff = '2026-12-05T08:00:00.000Z';
  const env = { CECELIA_TOONFLOW_SHIPPING_PROOF_FROM: cutoff };
  const inspectShipping = vi.fn(async () => null);
  const id = randomUUID();
  const routingId = randomUUID();
  const sourceId = 'coding-intent:' + id.replaceAll('-', '').repeat(2);
  const pilotEnv = { CECELIA_TOONFLOW_SHIPPING_PILOT_SOURCE_ID: sourceId };
  let runId = randomUUID();
  const payload = { repo: 'zenithjoy-toonflow', base_repo: repo, base_ref: 'refs/heads/master', branch,
    map_scope: ['toonflow_managed_coding'], base_sha: base, current_run_id: runId, routing_receipt_id: routingId,
    work_kind: 'coding_mutation', change_kind: 'capability_change', default_execution_profile: 'capability-change-v1' };
  const result = { ship_candidate: { task_id: id, repo, pr_number: pr, pr_url: candidate.url,
    head_sha: head, actor: 'fixture-coder' } };
  const insertRun = started => db.query(`INSERT INTO task_runs (task_id, run_id, started_at, context)
    VALUES ($1, $2, $3, $4::jsonb)`, [id, runId, started, {
    source: 'executor', task_type: 'codex_dev', executor: 'codex-bridge',
  }]);
  const evaluate = async (config = env) => {
    const { rows: [task] } = await db.query('SELECT * FROM tasks WHERE id = $1', [id]);
    return evaluateToonflowShippingPolicy({ db, task, env: config, expected: { candidate, branch, runId }, inspectShipping });
  };
  try {
    await db.query('BEGIN');
    await db.query(`INSERT INTO tasks (id,title,task_type,status,executor_kind,claimed_by,created_at,payload,result)
      VALUES ($1,'isolated shipping policy fixture','codex_dev','in_progress','external-worker','fixture-coder',$2,$3::jsonb,$4::jsonb)`,
    [id, '2026-12-05T07:59:59.999999Z', payload, result]);
    await db.query(`INSERT INTO work_routing_receipts
      (id,task_id,source,source_id,work_kind,pipeline,canonical_task_type,orchestrator,router_version,route_reason,
        change_kind,default_execution_profile,map_scope_validation_version,repo,map_scope)
      VALUES ($1,$2,'conversation',$3,'coding_mutation','agent_development','codex_dev',
        'work-router','work-router-v1','pilot fixture','capability_change','capability-change-v1',
        'active-business-node-v1',$4,$5::jsonb)`, [routingId, id, sourceId, payload.repo, JSON.stringify(payload.map_scope)]);
    await insertRun('2026-12-05T07:59:59.999999Z');
    expect(await evaluate()).toEqual({ mode: 'legacy' });
    expect(inspectShipping).not.toHaveBeenCalled();

    runId = randomUUID();
    await db.query("UPDATE tasks SET payload = jsonb_set(payload, '{current_run_id}', to_jsonb($2::text)) WHERE id = $1", [id, runId]);
    await insertRun(cutoff);
    expect(await evaluate()).toEqual({ mode: 'legacy' });
    expect(await evaluate({ ...env, ...pilotEnv })).toEqual({ mode: 'held', code: 'TOONFLOW_PREPARATION_REQUIRED' });
    expect(await evaluate({ ...env, CECELIA_TOONFLOW_SHIPPING_PILOT_SOURCE_ID: 'coding-intent:' + '0'.repeat(64) }))
      .toEqual({ mode: 'legacy' });
    await db.query('UPDATE tasks SET created_at = $2 WHERE id = $1', [id, cutoff]);
    expect(await evaluate()).toEqual({ mode: 'held', code: 'TOONFLOW_PREPARATION_REQUIRED' });
    await db.query("UPDATE tasks SET result = result || $2::jsonb WHERE id = $1", [id, {
      coding_pathway_prep_prd: { schema_version: 1, task_id: id, run_id: runId, actor: 'fixture-coder',
        prd: '明确目标、变更边界与验收方式。', next_steps: [] },
    }]);
    expect(await evaluate()).toEqual({ mode: 'held', code: 'TOONFLOW_SHIPPING_REQUEST_UNCONFIRMED' });
    const receipt = { schema_version: 'fleet-coding-shipping/v1', status: 'requested', task_id: id,
      run_id: runId, repo, branch, pr, base, head };
    inspectShipping.mockResolvedValueOnce(receipt);
    expect(await evaluate()).toEqual({ mode: 'explicit', receipt });

    expect(await evaluate({ CECELIA_TOONFLOW_SHIPPING_PILOT_SOURCE_ID: 'coding-intent:' + '0'.repeat(64) }))
      .toEqual({ mode: 'legacy' });
    expect(await evaluate(pilotEnv)).toEqual({ mode: 'held', code: 'TOONFLOW_SHIPPING_REQUEST_UNCONFIRMED' });
    inspectShipping.mockResolvedValueOnce(receipt);
    expect(await evaluate(pilotEnv)).toEqual({ mode: 'explicit', receipt });

    await db.query("UPDATE task_runs SET ended_at = NOW(), status = 'success' WHERE run_id = $1", [runId]);
    expect(await evaluate()).toEqual({ mode: 'held', code: 'TOONFLOW_SHIPPING_RUN_UNCONFIRMED' });
    expect(inspectShipping).toHaveBeenCalledTimes(4);
    await db.query("UPDATE tasks SET created_at = '2026-12-05T07:59:59.999999Z' WHERE id = $1", [id]);
    expect(await evaluate()).toEqual({ mode: 'legacy' });
    expect(await evaluate({ ...env, ...pilotEnv })).toEqual({ mode: 'held', code: 'TOONFLOW_SHIPPING_RUN_UNCONFIRMED' });
  } finally {
    await db.query('ROLLBACK');
    db.release();
  }
});
