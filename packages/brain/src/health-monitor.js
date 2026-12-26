import { queryQueueCounts, staleOwnership } from './lib/slot-ownership-count.js';

const THRESHOLDS = {
  dispatched_1h: { warning_below: 1, system_min_uptime_h: 3 },
  stuck_tasks: { warning_above: 3, critical_above: 10 },
  last_success_ago_min: { warning_above: 360 },
  queue_depth: { warning_above: 50 },
};

function unavailable(error) {
  return { error: error.message, ok: null, available: false };
}

function count(raw) {
  const value = Number(raw);
  if (raw == null || !Number.isSafeInteger(value) || value < 0) throw Error('invalid health count');
  return value;
}

async function runLayer2HealthCheck(pool) {
  const checks = {};
  try {
    const { rows: [row] } = await pool.query(`
      SELECT COUNT(*) FILTER (WHERE event_type='dispatched') AS cnt,
        COUNT(DISTINCT task_id) FILTER (WHERE event_type='dispatched') AS distinct_tasks,
        COUNT(task_id) FILTER (WHERE event_type='dispatched') AS identified,
        COUNT(*) FILTER (WHERE event_type='failed_dispatch') AS failed
      FROM dispatch_events WHERE created_at BETWEEN NOW()-INTERVAL '1 hour' AND NOW()
    `);
    const { rows: [age] } = await pool.query(`
      SELECT EXTRACT(EPOCH FROM (NOW() - MIN(created_at))) / 3600 AS uptime_h FROM tasks
    `);
    const uptime = Number(age.uptime_h);
    if (!Number.isFinite(uptime)) throw Error('invalid uptime');
    const distinct_tasks = count(row.distinct_tasks);
    const value = count(row.cnt);
    const threshold = THRESHOLDS.dispatched_1h;
    checks.dispatched_1h = {
      value, distinct_tasks, repeated: count(row.identified) - distinct_tasks, failed: count(row.failed),
      uptime_h: Math.round(uptime * 10) / 10,
      ok: value >= threshold.warning_below || uptime < threshold.system_min_uptime_h,
    };
  } catch (err) {
    checks.dispatched_1h = unavailable(err);
  }

  try {
    const { total, owners, unresolved, error } = await staleOwnership(pool);
    const value = total - (unresolved ?? owners.length);
    const ok = value <= THRESHOLDS.stuck_tasks.warning_above;
    if (error) {
      checks.stuck_tasks = { ...unavailable(error), value, total, unresolved, ok: ok ? null : false };
    } else {
      const headed = owners.filter(item => item.executor_kind === 'headed-session').length;
      const exited = owners.filter(item => item.stopped).length;
      checks.stuck_tasks = { value, total, headed, exited, external: owners.length - headed - exited, ok };
    }
  } catch (err) {
    checks.stuck_tasks = unavailable(err);
  }

  try {
    const { rows: [row] } = await pool.query(`
      SELECT COUNT(*) FILTER (WHERE finished BETWEEN NOW()-INTERVAL '1 hour' AND NOW()) AS completed,
        EXTRACT(EPOCH FROM (NOW() - MAX(finished))) / 60 AS ago_min
      FROM (SELECT COALESCE(completed_at, updated_at) AS finished FROM tasks WHERE status = 'completed') t
    `);
    const value = row.ago_min === null ? null : Math.round(row.ago_min);
    if (value !== null && !Number.isFinite(value)) throw Error('invalid completion age');
    checks.completed_1h = { value: count(row.completed), ok: true };
    checks.last_success_ago_min = { value, ok: value === null || value <= THRESHOLDS.last_success_ago_min.warning_above };
  } catch (err) {
    checks.completed_1h = checks.last_success_ago_min = unavailable(err);
  }

  try {
    const { rows: [row] } = await queryQueueCounts(pool);
    const value = count(row.eligible);
    checks.queue_depth = { value, total: count(row.count), ok: value <= THRESHOLDS.queue_depth.warning_above };
  } catch (err) {
    checks.queue_depth = unavailable(err);
  }

  for (const check of [checks.dispatched_1h, checks.last_success_ago_min]) {
    if (check.ok === false && !checks.queue_depth.value) {
      check.ok = checks.queue_depth.available === false ? null : true;
    }
  }

  const failing = Object.entries(checks)
    .filter(([, v]) => v.ok === false)
    .map(([k]) => k);

  // Check 5: callback_queue_stats — unprocessed + failed_retries counts
  let callback_queue_stats = { unprocessed: 0, failed_retries: 0 };
  try {
    const cqUnprocessed = await pool.query(`
      SELECT COUNT(*) AS cnt
      FROM callback_queue
      WHERE processed_at IS NULL
    `);
    const cqFailed = await pool.query(`
      SELECT COUNT(*) AS cnt
      FROM callback_queue
      WHERE retry_count >= 3
        AND processed_at IS NULL
    `);
    callback_queue_stats = {
      unprocessed: count(cqUnprocessed.rows[0].cnt),
      failed_retries: count(cqFailed.rows[0].cnt),
    };
  } catch (err) {
    callback_queue_stats = { unprocessed: null, failed_retries: null, available: false, error: err.message };
    console.error('[health-monitor] callback_queue_stats query failed (non-fatal):', err.message);
  }

  const level = calculateHealthLevel({ ...checks, callback_queue_stats });
  const result = {
    level,
    checks,
    failing,
    callback_queue_stats,
    summary: `Layer2Health: ${level} (${failing.length} issues: ${failing.join(', ') || 'none'})`,
    checked_at: new Date().toISOString(),
  };

  try {
    await recordHealthEvent(pool, result);
  } catch (recErr) {
    console.error('[health-monitor] Failed to record health event (non-fatal):', recErr.message);
  }
  return result;
}

/**
 * Calculate health level based on check results.
 * @param {Object} checks - { dispatched_1h, stuck_tasks, last_success_ago_min, queue_depth }
 * @returns {'healthy' | 'warning' | 'critical'}
 */
function calculateHealthLevel(checks) {
  const stuck = checks.stuck_tasks?.value ?? 0;
  const failCount = Object.values(checks).filter(v => v.ok === false).length;

  if (stuck > THRESHOLDS.stuck_tasks.critical_above || failCount >= 3) {
    return 'critical';
  }
  if (failCount >= 1) {
    return 'warning';
  }
  if (Object.values(checks).some(v => v.error || v.available === false)) return 'unknown';
  return 'healthy';
}

/**
 * Write health check result to cecelia_events table.
 * @param {import('pg').Pool} pool
 * @param {Object} result - from runLayer2HealthCheck
 */
async function recordHealthEvent(pool, result) {
  await pool.query(
    `INSERT INTO cecelia_events (event_type, source, payload)
     VALUES ('layer2_health', 'brain_health_monitor', $1)`,
    [JSON.stringify(result)]
  );
}

export {
  runLayer2HealthCheck,
  calculateHealthLevel,
  recordHealthEvent,
  THRESHOLDS,
};
