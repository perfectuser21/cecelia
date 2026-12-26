import { identityFields } from './managed-coding-exit-identity.js';

const integer = value => Number.isInteger(value) && value >= 0 && value <= 2147483647 ? value : null;

async function save(pool, task, run, evidence) {
  const input = integer(evidence.input_tokens);
  const cached = integer(evidence.cached_input_tokens);
  const validInput = input !== null && cached !== null && input >= cached;
  const values = [integer(evidence.execution_duration_ms), integer(evidence.peak_rss_mb),
    validInput ? input - cached : null, integer(evidence.output_tokens), validInput ? cached : null];
  if (values.every(value => value === null)) return;
  await pool.query(`INSERT INTO task_run_metrics
    (task_id,run_id,execution_duration_ms,peak_rss_mb,input_tokens,output_tokens,cache_read_tokens,retry_count)
    VALUES ($1,$2,$3,$4,$5,$6,$7,NULL)
    ON CONFLICT (task_id,run_id) DO UPDATE SET
      execution_duration_ms=COALESCE(task_run_metrics.execution_duration_ms,EXCLUDED.execution_duration_ms),
      peak_rss_mb=GREATEST(task_run_metrics.peak_rss_mb,EXCLUDED.peak_rss_mb),
      input_tokens=COALESCE(task_run_metrics.input_tokens,EXCLUDED.input_tokens),
      output_tokens=COALESCE(task_run_metrics.output_tokens,EXCLUDED.output_tokens),
      cache_read_tokens=COALESCE(task_run_metrics.cache_read_tokens,EXCLUDED.cache_read_tokens)`,
  [task,run,...values]);
}

export async function collectManagedMetrics(pool, inspect, after = '') {
  const scripts = await pool.query(`SELECT task_id,owner_key,confirmed_receipt->'terminal'->'execution_duration_ms' AS duration
    FROM capacity_reservations r
    WHERE owner_kind='script' AND status='released' AND released_at > now()-interval '24 hours'
      AND confirmed_receipt->>'owner_key'=owner_key AND confirmed_receipt->>'reservation_id'=id::text
      AND confirmed_receipt @> '{"status":"cleaned","absent":true,"tombstoned":true}'::jsonb
      AND EXISTS (SELECT 1 FROM task_runs tr WHERE tr.task_id=r.task_id AND tr.run_id=r.owner_key)
      AND confirmed_receipt->'terminal' ? 'execution_duration_ms'
      AND NOT EXISTS (SELECT 1 FROM task_run_metrics m WHERE m.task_id=r.task_id
        AND m.run_id=r.owner_key AND m.execution_duration_ms IS NOT NULL)
    ORDER BY released_at DESC LIMIT 100`);
  for (const {task_id,owner_key,duration} of scripts.rows) {
    await save(pool,task_id,owner_key,{execution_duration_ms:duration});
  }
  const coding = await pool.query(`SELECT r.task_id,r.run_id,r.context->'coding_launch' AS launch
    FROM task_runs r JOIN tasks t ON t.id=r.task_id
    WHERE t.task_type='codex_dev' AND r.context ? 'coding_launch' AND r.run_id > $1
      AND (r.started_at > now()-interval '24 hours' OR r.ended_at > now()-interval '24 hours')
      AND NOT EXISTS (SELECT 1 FROM task_run_metrics m WHERE m.task_id=r.task_id
        AND m.run_id=r.run_id AND m.execution_duration_ms IS NOT NULL)
    ORDER BY r.run_id LIMIT 10`,[after]);
  for (const {task_id,run_id,launch} of coding.rows) {
    if (!launch || launch.task_id !== task_id || launch.run_id !== run_id ||
      !['fleet-coding-start/v1','fleet-coding-inspect/v1'].includes(launch.schema_version)) continue;
    const identity = Object.fromEntries(identityFields.map(key => [key,launch[key]]));
    try {
      const receipt = await inspect({ pool, ...identity, metrics:true });
      if (receipt?.status === 'exited' && receipt.schema_version === 'fleet-coding-inspect/v1' &&
        identityFields.every(key => identity[key] === receipt[key]) && receipt.metrics) {
        await save(pool,task_id,run_id,receipt.metrics);
      }
    } catch {
      console.warn('[managed-metrics] 回执不可用',run_id);
    }
  }
  return coding.rows.length === 10 ? coding.rows.at(-1).run_id : '';
}

export function startManagedMetrics(pool) {
  let after = '';
  async function collect() {
    try {
      const { inspectManagedCodingRun } = await import('../execution-directory/coding-worker.js');
      after = await collectManagedMetrics(pool,inspectManagedCodingRun,after);
    } catch {
      console.warn('[managed-metrics] 采集失败');
    } finally {
      setTimeout(collect,60000).unref();
    }
  }
  setTimeout(collect,60000).unref();
}
