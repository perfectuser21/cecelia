import { spawn } from 'node:child_process'

const SQL = `
BEGIN READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '2s';
SET LOCAL TIME ZONE 'UTC';
WITH jobs AS MATERIALIZED (
  SELECT s.id, s.label AS name, NULLIF(s.interval_sec,0) AS "intervalSec",
         COALESCE(s.schedule_desc,'未登记') AS cadence, s.enabled,
         COALESCE(w.value_json->>'liveness_at', w.value_json->>'at')::timestamptz AS "lastSeen"
    FROM ops_schedule_entries s
    LEFT JOIN working_memory w ON w.key='scheduler_job_last_run:' || s.label
   WHERE s.active AND s.kind='brain_job'
), daily AS (
  SELECT trigger_ref AS name, count(*) AS count,
         count(*) FILTER (WHERE outcome='fail') AS failed,
         count(*) FILTER (WHERE outcome='timeout') AS timeouts
    FROM runs
   WHERE started_at >= now() - INTERVAL '24 hours' AND started_at <= now()
     AND trigger_kind='schedule' AND executor_id='brain-scheduler'
   GROUP BY trigger_ref
), recent AS (
  SELECT j.name, r.* FROM jobs j CROSS JOIN LATERAL (
    SELECT started_at AS at, outcome, run_id AS id,
           COALESCE(detail->>'summary'='{}',false) AS empty
      FROM runs
     WHERE schedule_entry_id=j.id AND started_at <= now()
       AND trigger_kind='schedule' AND executor_id='brain-scheduler'
     ORDER BY started_at DESC LIMIT 200
  ) r
  UNION ALL
  SELECT trigger_ref,started_at,outcome,run_id,COALESCE(detail->>'summary'='{}',false)
    FROM runs JOIN jobs j ON j.name=trigger_ref
   WHERE started_at >= now() - INTERVAL '24 hours' AND schedule_entry_id IS NULL AND trigger_kind='schedule'
     AND executor_id='brain-scheduler' AND started_at <= now()
), samples AS (
  SELECT *,row_number() OVER (PARTITION BY name ORDER BY at DESC,id DESC) AS pos FROM recent
), templates AS (
  SELECT title AS name,is_active AS active,COALESCE(cron_expression,'') AS cron,next_run_at AS next
    FROM recurring_tasks
)
SELECT jsonb_build_object(
  'at',now(),
  'jobs',COALESCE((SELECT jsonb_agg(to_jsonb(jobs)-'id' ORDER BY name) FROM jobs),'[]'),
  'templates',COALESCE((SELECT jsonb_agg(templates ORDER BY name) FROM templates),'[]'),
  'runs',COALESCE((SELECT jsonb_agg(to_jsonb(samples)-'pos' ORDER BY name,pos) FROM samples WHERE pos<=200),'[]'),
  'day',COALESCE((SELECT jsonb_agg(daily ORDER BY name) FROM daily),'[]'),
  'business',jsonb_build_object('opened',null)
);
ROLLBACK;
`

function ssh(command, input = '') {
  return new Promise((resolve, reject) => {
    const proc = spawn('ssh', ['-C', '-oBatchMode=yes', '-oConnectTimeout=5', '-oStrictHostKeyChecking=yes',
      'us-vps', command], { timeout: 24000, killSignal: 'SIGKILL', stdio: ['pipe','pipe','ignore'] })
    let text = ''
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', chunk => {
      text += chunk
      if (text.length > 16 * 1024 * 1024) proc.kill('SIGKILL')
    })
    proc.on('error', reject)
    proc.on('close', code => code === 0 ? resolve(text) : reject(Error('无法取证')))
    proc.stdin.on('error', reject)
    proc.stdin.end(input)
  })
}

async function probe(request) {
  try {
    const response = await request('http://localhost:5221/api/brain/health',
      { signal: AbortSignal.timeout(5000), redirect: 'error' })
    return response.ok && (await response.json()).status === 'healthy'
  } catch {
    return false
  }
}

async function enabled(remote) {
  try {
    const flag = await remote(`docker exec cecelia-node-brain node -p '!!process.env.CECELIA_COORDINATION_ORGS'`)
    return flag.trim() === 'true' ? true : flag.trim() === 'false' ? false : null
  } catch {
    return null
  }
}

export async function collect({ request = fetch, remote = ssh } = {}) {
  try {
    const [text, healthy, coordinationEnabled] = await Promise.all([
      remote('sudo -n -u postgres psql -X -qAt -v ON_ERROR_STOP=1 -d cecelia', SQL),
      probe(request), enabled(remote)
    ])
    const snapshot = JSON.parse(text)
    if (!Array.isArray(snapshot.jobs) || !snapshot.jobs.length) throw Error()
    return { ...snapshot, healthy, coordinationEnabled }
  } catch {
    throw Error('审计台账不可用')
  }
}
