/**
 * EventBus - Unified event recording for Cecelia's silent layer
 *
 * All critical operations emit events here. Events are stored in
 * cecelia_events table for audit, replay, and debugging.
 */

import pool from './db.js';

/**
 * Ensure cecelia_events table exists
 */
async function ensureEventsTable() {
  // IF NOT EXISTS仍申请DDL锁；已部署的完整索引先只读核实，避免维护事务阻塞启动及后续写入。
  const ready = async () => {
    const { rows } = await pool.query(`
      SELECT EXISTS (
        SELECT 1 FROM pg_catalog.pg_index
        WHERE indexrelid = pg_catalog.to_regclass('idx_cecelia_events_type_time')
          AND indrelid = pg_catalog.to_regclass('cecelia_events')
          AND indisvalid AND indisready
      ) AS ready
    `);
    return rows[0]?.ready === true;
  };
  if (await ready()) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cecelia_events (
      id SERIAL PRIMARY KEY,
      event_type VARCHAR(50) NOT NULL,
      source VARCHAR(50) NOT NULL,
      payload JSONB DEFAULT '{}',
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  // Index for querying by type and time
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_cecelia_events_type_time
    ON cecelia_events (event_type, created_at DESC)
  `);
  if (!await ready()) throw Object.assign(new Error('EVENTS_SCHEMA_NOT_READY'), { code: 'EVENTS_SCHEMA_NOT_READY' });
}

/**
 * 进程内订阅表：eventType → Set<handler>。
 * 落库是审计（cecelia_events），订阅是接线（如 run.finished → business-probe-judge，棒3a）；
 * 两者解耦：落库失败照样派发，订阅者抛错只 warn 不外溢。
 */
const listeners = new Map();

/**
 * 订阅一个事件类型。handler(payload, { eventType, source }) 可 async。
 * @returns {() => void} 取消订阅函数
 */
function on(eventType, handler) {
  if (typeof handler !== 'function') throw new TypeError('event-bus on() requires a function handler');
  if (!listeners.has(eventType)) listeners.set(eventType, new Set());
  listeners.get(eventType).add(handler);
  return () => off(eventType, handler);
}

function off(eventType, handler) {
  listeners.get(eventType)?.delete(handler);
}

async function dispatch(eventType, source, payload) {
  const handlers = listeners.get(eventType);
  if (!handlers?.size) return;
  for (const handler of [...handlers]) {
    try {
      await handler(payload, { eventType, source });
    } catch (err) {
      console.warn(`[event-bus] subscriber for ${eventType} failed (non-fatal):`, err.message);
    }
  }
}

/**
 * Emit an event
 * @param {string} eventType - e.g. task_dispatched, task_completed, task_failed, circuit_open, patrol_cleanup
 * @param {string} source - e.g. tick, executor, patrol, circuit_breaker
 * @param {Object} payload - Event data
 */
async function emit(eventType, source, payload = {}) {
  try {
    await pool.query(
      `INSERT INTO cecelia_events (event_type, source, payload) VALUES ($1, $2, $3)`,
      [eventType, source, payload]
    );
  } catch (err) {
    // Don't let event logging failures break the main flow
    console.error(`[event-bus] Failed to emit ${eventType}:`, err.message);
  }
  await dispatch(eventType, source, payload);
}

/** 仅供需要确认完整写入及订阅者执行的交付链路使用。 */
async function emitConfirmed(eventType, source, payload = {}) {
  await pool.query(
    `INSERT INTO cecelia_events (event_type, source, payload) VALUES ($1, $2, $3)`,
    [eventType, source, payload]
  );
  for (const handler of [...(listeners.get(eventType) ?? [])]) {
    await handler(payload, { eventType, source });
  }
  return { delivered: true };
}

/**
 * Query events with optional filters
 * @param {Object} options
 * @param {string} [options.eventType] - Filter by event type
 * @param {string} [options.source] - Filter by source
 * @param {number} [options.limit] - Max results (default 50)
 * @param {string} [options.since] - ISO timestamp to filter from
 * @returns {Array} Events
 */
async function queryEvents({ eventType, source, limit = 50, since } = {}) {
  const conditions = [];
  const params = [];
  let paramIdx = 1;

  if (eventType) {
    conditions.push(`event_type = $${paramIdx++}`);
    params.push(eventType);
  }
  if (source) {
    conditions.push(`source = $${paramIdx++}`);
    params.push(source);
  }
  if (since) {
    conditions.push(`created_at >= $${paramIdx++}`);
    params.push(since);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const result = await pool.query(
    `SELECT id, event_type, source, payload, created_at
     FROM cecelia_events ${where}
     ORDER BY created_at DESC
     LIMIT $${paramIdx}`,
    [...params, limit]
  );

  return result.rows;
}

/**
 * Get event counts by type for a time period
 * @param {string} since - ISO timestamp
 * @returns {Array} Counts by event type
 */
async function getEventCounts(since) {
  const result = await pool.query(
    `SELECT event_type, COUNT(*) as count
     FROM cecelia_events
     WHERE created_at >= $1
     GROUP BY event_type
     ORDER BY count DESC`,
    [since]
  );
  return result.rows;
}

export { ensureEventsTable, emit, emitConfirmed, on, off, queryEvents, getEventCounts };
