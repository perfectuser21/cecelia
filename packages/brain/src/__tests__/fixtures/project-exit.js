import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import { reconcileManagedCodingExit } from '../../lib/managed-coding-exit-reconcile.js';

export const exitFixtureSql = `
  CREATE TABLE callback_queue(task_id uuid,run_id text,processed_at timestamptz);
  CREATE TABLE task_leases(task_id uuid,released_at timestamptz,lease_until timestamptz,claimer text,claimed_at timestamptz);
  CREATE TABLE capacity_reservations(task_id uuid,status text);
  CREATE TABLE headed_task_takeovers(task_id uuid,previous_run_id text);
  CREATE TABLE kernel_controller_sessions(task_id uuid,status text);
  CREATE FUNCTION headed_lock_task(uuid) RETURNS void LANGUAGE sql AS 'SELECT public.headed_lock_task($1)';
  CREATE TRIGGER aa_headed_execution_guard BEFORE INSERT OR UPDATE ON callback_queue
    FOR EACH ROW EXECUTE FUNCTION public.headed_execution_insert_guard();
`;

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

export function interleaveWrite(pool, statement, write) {
  return {
    async connect() {
      const client = await pool.connect();
      return {
        release: () => client.release(),
        async query(sql, ...args) {
          if (statement && sql.includes(statement)) {
            statement = null;
            await write();
          }
          return client.query(sql, ...args);
        },
      };
    },
  };
}
