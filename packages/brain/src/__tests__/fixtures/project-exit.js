import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import { reconcileManagedCodingExit } from '../../lib/managed-coding-exit-reconcile.js';

export async function recordExit(db, id, repo) {
  const run = randomUUID();
  const actor = 'brain-tick-101';
  const launch = { task_id:id, run_id:run, repo, branch:'cp-previous', machine_id:'us-mac-m4',
    account_id:'team6', schema_version:'fleet-coding-start/v1', status:'accepted' };
  const candidate = { schema_version:1, stage:'candidate', task_id:id, current_run_id:run, repo, actor,
    pr_number:42, pr_url:`https://github.com/${repo}/pull/42`, head_sha:'b'.repeat(40), pr_state:'OPEN', merged:false };
  await db.query(`UPDATE tasks SET executor_kind='external-worker', claimed_by=$2, claimed_at=now(),
    payload=payload || $3::jsonb, result=$4 WHERE id=$1`, [id,actor,{current_run_id:run,orchestrator:'codex-bridge'},
    {ship_candidate:candidate,coding_pathway_selection:{actor},pending:['验收']}]);
  await db.query(`INSERT INTO task_runs(task_id,run_id,status,context,result) VALUES($1,$2,'running',$3,'{}')`,
    [id,run,{coding_launch:launch}]);
  const receipt = await reconcileManagedCodingExit({pool:db,taskId:id}, {
    inspect: async () => ({...launch,schema_version:'fleet-coding-inspect/v1',status:'exited',exit_code:1}),
    emit:vi.fn(),
  });
  expect(receipt.status).toBe('released');
  return {id,run,db};
}

export function beforeClaim(pool, write) {
  return {
    async connect() {
      const client = await pool.connect();
      return {
        release: () => client.release(),
        async query(sql, ...args) {
          if (sql.includes('UPDATE tasks SET claimed_by')) await write();
          return client.query(sql, ...args);
        },
      };
    },
  };
}
