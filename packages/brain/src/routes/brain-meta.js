import { Router } from 'express';
import pool from '../db.js';
import { readFileSync as _readFileSync, readdirSync } from 'fs';
import { callLLM as _callLLM } from '../llm-caller.js';
import { loadUserProfile, upsertUserProfile } from '../user-profile.js';
import { getRealtimeConfig, handleRealtimeTool } from '../orchestrator-realtime.js';
import { getActiveProfile } from '../model-profile.js';
import { registerAccountUsageRoutes } from './account-usage.js';
import { handleChat, handleChatStream } from '../orchestrator-chat.js';
import { handleCodingChat } from './coding-intent-auth.js';
import { acquireDeviceLock } from '../device-lock-helpers.js';
import { noteDeviceLockAcquire } from '../bypass-audit.js';
import { rateLimit } from 'express-rate-limit';
import {registerDeviceLockRelease} from './device-lock-release.js';

const router = Router();

// 仅匹配本模块的受保护路由计数，避免消耗其他Brain模块的额度。
const moduleRouteRateLimit = rateLimit({
  windowMs: 60_000,
  limit: 1200,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
});


// ============================================================
// Immune System API
// ============================================================

/**
 * GET /api/brain/policies
 * List absorption policies with optional filtering
 */
router.get('/policies', moduleRouteRateLimit, async (req, res) => {
  try {
    const { status, limit = 50, offset = 0 } = req.query;

    let query = `
      SELECT
        policy_id,
        signature,
        status,
        policy_json,
        risk_level,
        success_count,
        failure_count,
        created_at,
        promoted_at
      FROM absorption_policies
    `;

    const params = [];
    const whereClauses = [];

    if (status) {
      whereClauses.push(`status = $${params.length + 1}`);
      params.push(status);
    }

    if (whereClauses.length > 0) {
      query += ` WHERE ${whereClauses.join(' AND ')}`;
    }

    query += ` ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(parseInt(limit), parseInt(offset));

    const result = await pool.query(query, params);

    // Get total count
    let countQuery = `SELECT COUNT(*) as total FROM absorption_policies`;
    if (whereClauses.length > 0) {
      countQuery += ` WHERE ${whereClauses.join(' AND ')}`;
    }
    const countResult = await pool.query(countQuery, status ? [status] : []);

    res.json({
      success: true,
      data: result.rows,
      total: parseInt(countResult.rows[0].total)
    });
  } catch (err) {
    console.error('[API] Failed to list policies:', err.message);
    res.status(500).json({
      success: false,
      error: 'Failed to list policies',
      details: err.message
    });
  }
});

/**
 * GET /api/brain/policies/promotions
 * Get promotion history (probation → active)
 * NOTE: Must be before /policies/:id to avoid matching "promotions" as an ID
 */
router.get('/policies/promotions', moduleRouteRateLimit, async (req, res) => {
  try {
    const { limit = 20, days = 7 } = req.query;

    const result = await pool.query(`
      SELECT
        pe.policy_id,
        ap.signature,
        pe.evaluated_at as promoted_at,
        ap.risk_level,
        COUNT(DISTINCT CASE WHEN pe.mode = 'simulate' THEN pe.eval_id END) as simulations,
        ROUND(
          COUNT(DISTINCT CASE WHEN pe.mode = 'simulate' AND pe.result = 'would_succeed' THEN pe.eval_id END)::numeric /
          NULLIF(COUNT(DISTINCT CASE WHEN pe.mode = 'simulate' THEN pe.eval_id END), 0),
          2
        ) as pass_rate
      FROM policy_evaluations pe
      JOIN absorption_policies ap ON pe.policy_id = ap.policy_id
      WHERE
        pe.mode = 'promote'
        AND pe.evaluated_at >= NOW() - INTERVAL '${parseInt(days)} days'
      GROUP BY pe.policy_id, ap.signature, pe.evaluated_at, ap.risk_level
      ORDER BY pe.evaluated_at DESC
      LIMIT $1
    `, [parseInt(limit)]);

    res.json({
      success: true,
      data: result.rows
    });
  } catch (err) {
    console.error('[API] Failed to get promotions:', err.message);
    res.status(500).json({
      success: false,
      error: 'Failed to get promotions',
      details: err.message
    });
  }
});

/**
 * GET /api/brain/policies/:id
 * Get single policy with recent evaluations
 */
router.get('/policies/:id', moduleRouteRateLimit, async (req, res) => {
  try {
    const { id } = req.params;

    // Get policy
    const policyResult = await pool.query(`
      SELECT
        policy_id,
        signature,
        status,
        policy_json,
        risk_level,
        success_count,
        failure_count,
        created_at,
        promoted_at
      FROM absorption_policies
      WHERE policy_id = $1
    `, [id]);

    if (policyResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Policy not found'
      });
    }

    const policy = policyResult.rows[0];

    // Get recent 10 evaluations
    const evalsResult = await pool.query(`
      SELECT
        eval_id,
        task_id,
        mode,
        result,
        evaluated_at,
        details
      FROM policy_evaluations
      WHERE policy_id = $1
      ORDER BY evaluated_at DESC
      LIMIT 10
    `, [id]);

    policy.evaluations = evalsResult.rows;

    res.json({
      success: true,
      data: policy
    });
  } catch (err) {
    console.error('[API] Failed to get policy:', err.message);
    res.status(500).json({
      success: false,
      error: 'Failed to get policy',
      details: err.message
    });
  }
});

/**
 * GET /api/brain/policies/:id/evaluations
 * Get policy evaluation history with pagination
 */
router.get('/policies/:id/evaluations', moduleRouteRateLimit, async (req, res) => {
  try {
    const { id } = req.params;
    const { limit = 20, offset = 0 } = req.query;

    // Check if policy exists
    const policyCheck = await pool.query(`
      SELECT policy_id FROM absorption_policies WHERE policy_id = $1
    `, [id]);

    if (policyCheck.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Policy not found'
      });
    }

    // Get evaluations
    const result = await pool.query(`
      SELECT
        eval_id,
        task_id,
        mode,
        result,
        evaluated_at,
        details
      FROM policy_evaluations
      WHERE policy_id = $1
      ORDER BY evaluated_at DESC
      LIMIT $2 OFFSET $3
    `, [id, parseInt(limit), parseInt(offset)]);

    // Get total count
    const countResult = await pool.query(`
      SELECT COUNT(*) as total FROM policy_evaluations WHERE policy_id = $1
    `, [id]);

    res.json({
      success: true,
      data: result.rows,
      total: parseInt(countResult.rows[0].total)
    });
  } catch (err) {
    console.error('[API] Failed to get policy evaluations:', err.message);
    res.status(500).json({
      success: false,
      error: 'Failed to get policy evaluations',
      details: err.message
    });
  }
});

/**
 * PATCH /api/brain/policies/:id/status
 * Update policy status (manual control)
 */
router.patch('/policies/:id/status', moduleRouteRateLimit, async (req, res) => {
  try {
    const { id } = req.params;
    const { status, reason } = req.body;

    if (!status) {
      return res.status(400).json({
        success: false,
        error: 'Missing required parameter: status'
      });
    }

    const validStatuses = ['draft', 'probation', 'active', 'disabled'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        error: `Invalid status. Must be one of: ${validStatuses.join(', ')}`
      });
    }

    // Update status
    const result = await pool.query(`
      UPDATE absorption_policies
      SET status = $1, updated_at = NOW()
      WHERE policy_id = $2
      RETURNING policy_id
    `, [status, id]);

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Policy not found'
      });
    }

    // Log event
    await pool.query(`
      INSERT INTO cecelia_events (event_type, payload)
      VALUES ('policy_status_updated', $1)
    `, [JSON.stringify({ policy_id: id, status, reason, updated_by: 'api' })]);

    res.json({
      success: true,
      message: `Policy status updated to ${status}`
    });
  } catch (err) {
    console.error('[API] Failed to update policy status:', err.message);
    res.status(500).json({
      success: false,
      error: 'Failed to update policy status',
      details: err.message
    });
  }
});

/**
 * GET /api/brain/failures/signatures
 * Get failure signatures statistics
 */
router.get('/failures/signatures', moduleRouteRateLimit, async (req, res) => {
  try {
    const { limit = 20, min_count = 1 } = req.query;

    const result = await pool.query(`
      SELECT
        fs.signature,
        fs.count,
        fs.first_seen,
        fs.last_seen,
        COUNT(DISTINCT CASE WHEN ap.status = 'active' THEN ap.policy_id END) as active_policies,
        COUNT(DISTINCT CASE WHEN ap.status = 'probation' THEN ap.policy_id END) as probation_policies
      FROM failure_signatures fs
      LEFT JOIN absorption_policies ap ON fs.signature = ap.signature
      WHERE fs.count >= $1
      GROUP BY fs.signature, fs.count, fs.first_seen, fs.last_seen
      ORDER BY fs.count DESC
      LIMIT $2
    `, [parseInt(min_count), parseInt(limit)]);

    res.json({
      success: true,
      data: result.rows
    });
  } catch (err) {
    console.error('[API] Failed to get failure signatures:', err.message);
    res.status(500).json({
      success: false,
      error: 'Failed to get failure signatures',
      details: err.message
    });
  }
});

/**
 * GET /api/brain/failures/signatures/:signature
 * Get single failure signature with related policies
 */
router.get('/failures/signatures/:signature', moduleRouteRateLimit, async (req, res) => {
  try {
    const { signature } = req.params;

    // Get signature info
    const sigResult = await pool.query(`
      SELECT signature, count, first_seen, last_seen
      FROM failure_signatures
      WHERE signature = $1
    `, [signature]);

    if (sigResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'Signature not found'
      });
    }

    const signatureData = sigResult.rows[0];

    // Get related policies
    const policiesResult = await pool.query(`
      SELECT
        policy_id,
        status,
        policy_json,
        risk_level,
        success_count,
        failure_count,
        created_at,
        promoted_at
      FROM absorption_policies
      WHERE signature = $1
      ORDER BY
        CASE status
          WHEN 'active' THEN 1
          WHEN 'probation' THEN 2
          WHEN 'draft' THEN 3
          WHEN 'disabled' THEN 4
        END,
        created_at DESC
    `, [signature]);

    signatureData.policies = policiesResult.rows;

    res.json({
      success: true,
      data: signatureData
    });
  } catch (err) {
    console.error('[API] Failed to get signature details:', err.message);
    res.status(500).json({
      success: false,
      error: 'Failed to get signature details',
      details: err.message
    });
  }
});

/**
 * GET /api/brain/immune/dashboard
 * Immune system overview with aggregated data
 */
router.get('/immune/dashboard', moduleRouteRateLimit, async (req, res) => {
  try {
    // Policy statistics
    const policyStats = await pool.query(`
      SELECT
        status,
        COUNT(*) as count
      FROM absorption_policies
      GROUP BY status
    `);

    const policies = {
      draft: 0,
      probation: 0,
      active: 0,
      disabled: 0,
      total: 0
    };

    policyStats.rows.forEach(row => {
      policies[row.status] = parseInt(row.count);
      policies.total += parseInt(row.count);
    });

    // Quarantine statistics (reuse existing data)
    const quarantineStats = await pool.query(`
      SELECT
        COUNT(*) as total,
        COUNT(CASE WHEN quarantine_reason = 'failure_threshold' THEN 1 END) as failure_threshold,
        COUNT(CASE WHEN quarantine_reason = 'manual' THEN 1 END) as manual,
        COUNT(CASE WHEN quarantine_reason = 'resource_hog' THEN 1 END) as resource_hog
      FROM tasks
      WHERE status = 'quarantined'
    `);

    const quarantine = {
      total: parseInt(quarantineStats.rows[0].total),
      by_reason: {
        failure_threshold: parseInt(quarantineStats.rows[0].failure_threshold),
        manual: parseInt(quarantineStats.rows[0].manual),
        resource_hog: parseInt(quarantineStats.rows[0].resource_hog)
      }
    };

    // Top failure signatures
    const topSignatures = await pool.query(`
      SELECT signature, count
      FROM failure_signatures
      ORDER BY count DESC
      LIMIT 10
    `);

    // Recent promotions
    const recentPromotions = await pool.query(`
      SELECT
        pe.policy_id,
        ap.signature,
        pe.evaluated_at as promoted_at
      FROM policy_evaluations pe
      JOIN absorption_policies ap ON pe.policy_id = ap.policy_id
      WHERE pe.mode = 'promote'
      ORDER BY pe.evaluated_at DESC
      LIMIT 5
    `);

    res.json({
      success: true,
      data: {
        policies,
        quarantine,
        failures: {
          top_signatures: topSignatures.rows
        },
        recent_promotions: recentPromotions.rows
      }
    });
  } catch (err) {
    console.error('[API] Failed to get immune dashboard:', err.message);
    res.status(500).json({
      success: false,
      error: 'Failed to get immune dashboard',
      details: err.message
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/brain/immune/sweep - Manually trigger zombie sweep
// GET /api/brain/immune/status - Return last zombie sweep result
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/brain/immune/sweep
 * Manually trigger a zombie sweep across all three dimensions.
 */
router.post('/immune/sweep', async (req, res) => {
  try {
    const { zombieSweep } = await import('../zombie-sweep.js');
    const result = await zombieSweep();
    res.json({
      success: true,
      data: result
    });
  } catch (err) {
    console.error('[API] Failed to run zombie sweep:', err.message);
    res.status(500).json({
      success: false,
      error: 'Failed to run zombie sweep',
      details: err.message
    });
  }
});

/**
 * GET /api/brain/immune/status
 * Return the last zombie sweep result from working_memory.
 */
router.get('/immune/status', async (req, res) => {
  try {
    const { getZombieSweepStatus } = await import('../zombie-sweep.js');
    const status = await getZombieSweepStatus();
    res.json({
      success: true,
      data: status
    });
  } catch (err) {
    console.error('[API] Failed to get zombie sweep status:', err.message);
    res.status(500).json({
      success: false,
      error: 'Failed to get zombie sweep status',
      details: err.message
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/brain/routing/decisions - Thalamus routing decision history
// ─────────────────────────────────────────────────────────────────────────────
router.get('/routing/decisions', moduleRouteRateLimit, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const offset = parseInt(req.query.offset) || 0;
    const routeType = req.query.route_type || null;
    const eventType = req.query.event_type || null;
    const since = req.query.since || null;
    const hours = parseInt(req.query.hours) || 24;

    const conditions = ["event_type = 'routing_decision'"];
    const values = [];
    let idx = 1;

    if (since) {
      conditions.push(`created_at >= $${idx++}`);
      values.push(since);
    } else {
      conditions.push(`created_at >= NOW() - INTERVAL '${hours} hours'`);
    }

    if (routeType) {
      conditions.push(`payload->>'route_type' = $${idx++}`);
      values.push(routeType);
    }

    if (eventType) {
      conditions.push(`payload->>'event_type' = $${idx++}`);
      values.push(eventType);
    }

    const whereClause = conditions.join(' AND ');

    const [dataResult, countResult] = await Promise.all([
      pool.query(`
        SELECT
          id,
          payload->>'route_type' AS route_type,
          payload->>'event_type' AS event_type,
          (payload->>'confidence')::float AS confidence,
          (payload->>'level')::int AS level,
          payload->'actions' AS actions,
          payload->>'rationale' AS rationale,
          (payload->>'latency_ms')::int AS latency_ms,
          created_at AS timestamp
        FROM cecelia_events
        WHERE ${whereClause}
        ORDER BY created_at DESC
        LIMIT $${idx} OFFSET $${idx + 1}
      `, [...values, limit, offset]),
      pool.query(`
        SELECT COUNT(*) AS total
        FROM cecelia_events
        WHERE ${whereClause}
      `, values)
    ]);

    res.json({
      success: true,
      decisions: dataResult.rows,
      count: dataResult.rows.length,
      total: parseInt(countResult.rows[0].total),
      limit,
      offset
    });
  } catch (err) {
    console.error('[API] Failed to get routing decisions:', err.message);
    res.status(500).json({ success: false, error: 'Failed to get routing decisions', details: err.message });
  }
});

// POST /api/brain/manual-mode — 启用/禁用手动模式（暂停自动任务创建）
router.post('/manual-mode', moduleRouteRateLimit, async (req, res) => {
  try {
    const { enabled } = req.body;
    await pool.query(`
      INSERT INTO working_memory (key, value_json, updated_at)
      VALUES ('manual_mode', $1, NOW())
      ON CONFLICT (key) DO UPDATE SET value_json = $1, updated_at = NOW()
    `, [{ enabled: !!enabled }]);
    console.log(`[brain] Manual mode ${enabled ? 'enabled' : 'disabled'}`);
    res.json({ success: true, manual_mode: !!enabled });
  } catch (err) {
    console.error('[API] Failed to set manual mode:', err.message);
    res.status(500).json({ success: false, error: 'Failed to set manual mode', details: err.message });
  }
});

// GET /api/brain/manual-mode — 查询手动模式状态
router.get('/manual-mode', moduleRouteRateLimit, async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT value_json FROM working_memory WHERE key = 'manual_mode'"
    );
    const enabled = result.rows.length > 0 && result.rows[0].value_json?.enabled === true;
    res.json({ success: true, manual_mode: enabled });
  } catch (err) {
    console.error('[API] Failed to get manual mode:', err.message);
    res.status(500).json({ success: false, error: 'Failed to get manual mode', details: err.message });
  }
});

/**
 * triggerAutoRCA — 任务失败时自动触发 RCA（依赖注入，便于测试）
 * @param {object} opts
 * @param {string} opts.task_id
 * @param {string} opts.errorMsg
 * @param {object} opts.classification - { class, pattern }
 * @param {function} opts.shouldAnalyzeFailure - async (task_id, errorMsg) => { should_analyze, signature, cached_result? }
 * @param {function} opts.performRCA - async ({ task_id, error, classification }) => {}
 */
export async function triggerAutoRCA({ task_id, errorMsg, classification, shouldAnalyzeFailure, performRCA }) {
  // BILLING_CAP 类型不需要 RCA
  if (classification?.class === 'BILLING_CAP') {
    console.log(`[AutoRCA] Skip task=${task_id}: BILLING_CAP`);
    return;
  }

  try {
    // 去重检查
    const dedup = await shouldAnalyzeFailure(task_id, errorMsg);
    if (!dedup.should_analyze) {
      console.log(`[AutoRCA] Skip task=${task_id}: duplicate (signature=${dedup.signature})`);
      return;
    }

    // 执行 RCA
    console.log(`[AutoRCA] Analyzing task=${task_id}`);
    await performRCA({ task_id, error: errorMsg, classification });
  } catch (err) {
    console.error(`[AutoRCA] Error analyzing task=${task_id}: ${err.message}`);
  }
}

// ==================== Orchestrator Chat ====================

/**
 * POST /api/brain/orchestrator/chat
 * Cecelia 嘴巴对话端点
 *
 * Request: { message: string, context?: { conversation_id, history }, messages?: Array<{role, content}> }
 * Response: { reply: string, routing_level: number, intent: string }
 */
router.post('/orchestrator/chat', async (req, res) => {
  try {
    const { message, context, messages, image_base64, image_media_type } = req.body;

    if (!message || typeof message !== 'string') {
      return res.status(400).json({
        error: 'Invalid request',
        message: 'message is required and must be a string',
      });
    }

    const coding = await handleCodingChat(req, message);
    if (coding) return res.json(coding);

    // 构建图片 content block（如有）
    const imageContent = image_base64
      ? [{ type: 'image', source: { type: 'base64', media_type: image_media_type || 'image/jpeg', data: image_base64 } }]
      : null;

    const result = await handleChat(message, context || {}, Array.isArray(messages) ? messages : [], imageContent);
    res.json(result);
  } catch (err) {
    console.error('[API] orchestrator/chat error:', err.message);
    res.status(500).json({
      error: 'Chat failed',
      message: err.message,
    });
  }
});

/**
 * POST /api/brain/orchestrator/chat/stream
 * Cecelia 嘴巴流式对话端点（SSE）
 *
 * Request: { message: string, context?: object, messages?: Array<{role, content}> }
 * Response: text/event-stream — 每行格式 `data: <chunk>\n\n`，结束为 `data: [DONE]\n\n`
 */
router.post('/orchestrator/chat/stream', async (req, res) => {
  const { message, context, messages, image_base64, image_media_type } = req.body;

  if (!message || typeof message !== 'string') {
    res.status(400).json({ error: 'Invalid request', message: 'message is required and must be a string' });
    return;
  }

  // 构建图片 content block（如有）
  const streamImageContent = image_base64
    ? [{ type: 'image', source: { type: 'base64', media_type: image_media_type || 'image/jpeg', data: image_base64 } }]
    : null;

  // SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // 禁用 nginx 缓冲
  res.flushHeaders();

  let closed = false;
  res.on('close', () => { closed = true; });

  try {
    const coding = await handleCodingChat(req, message);
    if (coding) {
      if (!closed) {
        const { reply, task_id, codingIntake } = coding;
        res.write(`data: ${JSON.stringify({ delta: reply, task_id, codingIntake })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
      return;
    }
    if (streamImageContent) {
      // 有图片：stream provider 不支持 vision，降级为非流式 handleChat
      const result = await handleChat(message, context || {}, Array.isArray(messages) ? messages : [], streamImageContent);
      if (!closed) {
        const reply = result?.reply || '';
        if (reply) res.write(`data: ${JSON.stringify({ delta: reply })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
    } else {
    await handleChatStream(
      message,
      context || {},
      Array.isArray(messages) ? messages : [],
      (delta, isDone) => {
        if (closed) return;
        if (isDone) {
          res.write('data: [DONE]\n\n');
          res.end();
        } else if (delta) {
          res.write(`data: ${JSON.stringify({ delta })}\n\n`);
        }
      }
    );
    }
  } catch (err) {
    console.error('[API] orchestrator/chat/stream error:', err.message);
    if (!closed) {
      res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }
});

/**
 * POST /api/brain/diary
 * 废书端点 — 将用户的日记/碎碎念写入 memory_stream
 *
 * Request: { content: string }
 * Response: { ok: true, id: uuid }
 *
 * source_type='diary', importance=6, memory_type='reflection'
 * 使用 content_hash 去重（同一内容不重复写入）
 */
router.post('/diary', moduleRouteRateLimit, async (req, res) => {
  const { content } = req.body;

  if (!content || typeof content !== 'string' || content.trim().length === 0) {
    res.status(400).json({ error: 'content is required' });
    return;
  }

  const text = content.trim();

  try {
    const result = await pool.query(
      `INSERT INTO memory_stream (content, importance, memory_type, source_type)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [text, 6, 'reflection', 'diary']
    );

    console.log(`[diary] Saved to memory_stream id=${result.rows[0].id} len=${text.length}`);
    res.json({ ok: true, id: result.rows[0].id });
  } catch (err) {
    console.error('[diary] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/brain/orchestrator/chat/history
 * 返回最近 N 条对话历史（从 cecelia_events 重建消息对）
 *
 * Query: ?limit=20 (默认 20，最大 100)
 * Response: Array<{ role: 'user'|'assistant', content: string, created_at: string }>
 */
router.get('/orchestrator/chat/history', moduleRouteRateLimit, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 20, 100);

    const result = await pool.query(
      `SELECT payload, created_at FROM cecelia_events
       WHERE event_type = 'orchestrator_chat'
       ORDER BY created_at DESC
       LIMIT $1`,
      [limit]
    );

    // 从新到旧倒序排列，重建为时间正序的消息对数组
    const messages = result.rows.reverse().flatMap(row => {
      const p = row.payload;
      const createdAt = row.created_at;
      return [
        { role: 'user', content: p.user_message || '', created_at: createdAt },
        { role: 'assistant', content: p.reply || p.reply_preview || '', created_at: createdAt },
      ];
    });

    res.json(messages);
  } catch (err) {
    console.error('[API] orchestrator/chat/history error:', err.message);
    res.status(500).json({
      error: 'Failed to fetch chat history',
      message: err.message,
    });
  }
});

// ==================== User Profile ====================

/**
 * GET /api/brain/user/profile
 * 查询当前用户画像
 */
router.get('/user/profile', async (_req, res) => {
  try {
    const profile = await loadUserProfile(pool, 'owner');
    res.json({ profile: profile || null });
  } catch (err) {
    console.error('[API] user/profile GET error:', err.message);
    res.status(500).json({ error: 'Failed to load user profile', message: err.message });
  }
});

/**
 * PUT /api/brain/user/profile
 * 手动更新用户画像
 * Body: { display_name?, focus_area?, preferred_style?, timezone?, raw_facts? }
 */
router.put('/user/profile', async (req, res) => {
  try {
    const { display_name, focus_area, preferred_style, timezone, raw_facts } = req.body || {};
    const facts = { display_name, focus_area, preferred_style, timezone, raw_facts };
    const updated = await upsertUserProfile(pool, 'owner', facts);
    res.json({ profile: updated });
  } catch (err) {
    console.error('[API] user/profile PUT error:', err.message);
    res.status(500).json({ error: 'Failed to update user profile', message: err.message });
  }
});

// ==================== Orchestrator Realtime ====================

/**
 * GET /api/brain/orchestrator/realtime/config
 * 返回 OpenAI Realtime API 配置（api_key, model, voice, tools）
 */
router.get('/orchestrator/realtime/config', (_req, res) => {
  const result = getRealtimeConfig();
  if (!result.success) {
    return res.status(500).json(result);
  }
  res.json(result);
});

/**
 * POST /api/brain/orchestrator/realtime/tool
 * 处理 Realtime 语音会话中的工具调用
 *
 * Request: { tool_name: string, arguments?: object }
 * Response: { success: boolean, result?: object, error?: string }
 */
router.post('/orchestrator/realtime/tool', async (req, res) => {
  try {
    const { tool_name, arguments: args } = req.body;

    if (!tool_name || typeof tool_name !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'tool_name is required and must be a string',
      });
    }

    const result = await handleRealtimeTool(tool_name, args || {});
    res.json(result);
  } catch (err) {
    console.error('[API] orchestrator/realtime/tool error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==================== Staff API ====================

/**
 * GET /api/brain/staff
 * 返回所有员工列表，含角色和模型配置
 */
router.get('/staff', moduleRouteRateLimit, async (_req, res) => {
  try {
    const fs = await import('fs');
    const _path = await import('path');

    // 1. 读 workers.config.json
    const workersPath = '/Users/administrator/perfect21/cecelia/packages/workflows/staff/workers.config.json';
    const workersRaw = fs.readFileSync(workersPath, 'utf-8');
    const workersConfig = JSON.parse(workersRaw);

    // 2. 读 model_map（当前 active profile）
    const activeProfile = getActiveProfile();
    const modelMap = activeProfile?.config?.executor?.model_map || {};

    // 3. 合并数据
    const teams = workersConfig.teams.map(team => ({
      id: team.id,
      name: team.name,
      area: team.area || null,
      department: team.department || null,
      level: team.level,
      icon: team.icon,
      description: team.description,
      workers: team.workers.map(worker => {
        // 从 model_map 找对应模型（按 worker.id 或 worker.skill）
        const skillKey = worker.skill?.replace('/', '') || worker.id;
        const modelEntry = modelMap[skillKey] || modelMap[worker.id] || {};
        // 取第一个非 null 的 provider/model
        let activeModel = null;
        let activeProvider = null;
        for (const [provider, model] of Object.entries(modelEntry)) {
          if (model) {
            activeProvider = provider;
            activeModel = model;
            break;
          }
        }
        const credentialsFile = modelEntry.credentials || modelEntry.minimax_credentials || worker.credentials_file || null;
        return {
          id: worker.id,
          name: worker.name,
          alias: worker.alias || null,
          icon: worker.icon,
          type: worker.type,
          role: worker.role,
          skill: worker.skill || null,
          description: worker.description,
          abilities: worker.abilities || [],
          gradient: worker.gradient || null,
          model: {
            provider: activeProvider,
            name: activeModel,
            full_map: modelEntry,
            credentials_file: credentialsFile,
          },
        };
      }),
    }));

    res.json({
      success: true,
      version: workersConfig.version,
      areas: workersConfig.areas || {},
      teams,
      total_workers: teams.reduce((sum, t) => sum + t.workers.length, 0),
    });
  } catch (err) {
    console.error('[API] staff error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

registerAccountUsageRoutes(router, pool, moduleRouteRateLimit);

// ==================== Memory Search API ====================

/**
 * POST /api/brain/memory-search
 * Claude Code 接口：语义检索 Cecelia memory_stream
 *
 * Request: { query: string, limit?: number (default 5) }
 * Response: { ok: true, matches: [{ content, memory_type, importance, summary, similarity }] }
 */
router.post('/memory-search', moduleRouteRateLimit, async (req, res) => {
  const { query, limit = 5 } = req.body || {};

  if (!query || typeof query !== 'string' || !query.trim()) {
    return res.status(400).json({ ok: false, error: 'Missing required parameter: query' });
  }

  if (!process.env.OPENAI_API_KEY) {
    return res.status(503).json({ ok: false, error: 'OPENAI_API_KEY not configured' });
  }

  try {
    const { generateEmbedding } = await import('../openai-client.js');
    const embedding = await generateEmbedding(query.trim().substring(0, 2000));
    const embStr = '[' + embedding.join(',') + ']';

    const safeLimit = Math.min(Math.max(1, parseInt(limit) || 5), 20);

    const result = await pool.query(
      `SELECT content, memory_type, importance, summary,
              ROUND((1 - (embedding <=> $1::vector))::numeric, 4) AS similarity
       FROM memory_stream
       WHERE embedding IS NOT NULL
         AND status = 'active'
       ORDER BY embedding <=> $1::vector
       LIMIT $2`,
      [embStr, safeLimit]
    );

    res.json({ ok: true, matches: result.rows });
  } catch (err) {
    console.error('[memory-search] error:', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ==================== Runner Status API ====================

/**
 * GET /api/brain/runner-status
 * 实时返回 slot 状态（3区：user/cecelia/taskPool）
 * 每个活跃 slot 含 account/model/task_title/started_at
 */
router.get('/runner-status', moduleRouteRateLimit, async (_req, res) => {
  try {
    const { calculateSlotBudget } = await import('../slot-allocator.js');
    const budget = await calculateSlotBudget();

    const result = await pool.query(`
      SELECT id, title, task_type, status, started_at,
             payload->>'dispatched_account' AS account_id,
             payload->>'dispatched_model'   AS model,
             payload->>'decomposition'      AS decomposition,
             payload->>'requires_cortex'    AS requires_cortex
      FROM tasks
      WHERE status = 'in_progress'
      ORDER BY started_at ASC NULLS LAST
      LIMIT 20
    `);

    const now = Date.now();
    const tasks = result.rows.map(r => ({
      task_id:     r.id,
      task_title:  r.title,
      task_type:   r.task_type,
      account_id:  r.account_id || null,
      model:       r.model || null,
      started_at:  r.started_at,
      duration_ms: r.started_at ? now - new Date(r.started_at).getTime() : null,
      zone: (r.decomposition || r.requires_cortex === 'true') ? 'cecelia' : 'taskPool',
    }));

    const ceceliaTasks  = tasks.filter(t => t.zone === 'cecelia');
    const taskPoolTasks = tasks.filter(t => t.zone === 'taskPool');

    const buildSlots = (zoneTasks, capacity, zone) =>
      Array.from({ length: capacity }, (_, i) => {
        const t = zoneTasks[i];
        return t ? { slot: i + 1, zone, active: true, ...t } : { slot: i + 1, zone, active: false };
      });

    const ceceliaSlots  = buildSlots(ceceliaTasks,  budget.cecelia.budget,  'cecelia');
    const taskPoolSlots = buildSlots(taskPoolTasks,  budget.taskPool.budget, 'taskPool');
    const userSlots     = Array.from({ length: budget.user.budget }, (_, i) => ({
      slot: i + 1, zone: 'user', active: i < budget.user.used,
      task_title: i < budget.user.used ? '用户会话' : null,
    }));

    res.json({
      ok: true,
      total: budget.total,
      zones: {
        user:     { budget: budget.user.budget,     used: budget.user.used,     slots: userSlots },
        cecelia:  { budget: budget.cecelia.budget,  used: budget.cecelia.used,  slots: ceceliaSlots },
        taskPool: { budget: budget.taskPool.budget, used: budget.taskPool.used, slots: taskPoolSlots },
      },
      updated_at: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ==================== Credentials API ====================

/**
 * GET /api/brain/credentials
 * 返回 API 账户列表（扫描 ~/.credentials/*.json）
 */
router.get('/credentials', moduleRouteRateLimit, async (_req, res) => {
  const credentials = [];

  const credDir = process.env.CREDENTIALS_DIR || `${process.env.HOME || '/Users/administrator'}/.credentials`;
  try {
    const files = readdirSync(credDir);
    files.filter(f => f.endsWith('.json')).sort().forEach(file => {
      const name = file.replace('.json', '');
      let provider = 'openai';
      if (name.startsWith('minimax')) provider = 'minimax';
      else if (name.startsWith('openai')) provider = 'openai';
      credentials.push({
        name,
        type: 'api_key',
        provider
      });
    });
  } catch { /* dir may not exist in test env */ }

  res.json({ credentials });
});

// ==================== Skills Registry API ====================

/**
 * GET /api/brain/skills-registry
 * 返回所有注册的 Skills 和 Agents（从 cecelia-workflows 读取）
 */
router.get('/skills-registry', async (_req, res) => {
  try {
    const fs = await import('fs');
    const path = await import('path');

    const WORKFLOWS_BASE = '/Users/administrator/perfect21/cecelia/packages/workflows';

    function parseSkillMd(filePath) {
      try {
        const content = fs.readFileSync(filePath, 'utf-8');
        // 解析 YAML frontmatter（--- ... ---）
        const match = content.match(/^---\n([\s\S]*?)\n---/);
        if (!match) return null;

        const frontmatter = {};
        for (const line of match[1].split('\n')) {
          const colonIdx = line.indexOf(':');
          if (colonIdx === -1) continue;
          const key = line.slice(0, colonIdx).trim();
          let value = line.slice(colonIdx + 1).trim();
          // 去掉引号
          value = value.replace(/^["']|["']$/g, '');
          if (key && value) frontmatter[key] = value;
        }
        // description 可能是多行，取 | 之后的第一行
        const descMatch = content.match(/^description:\s*\|\n\s+(.*)/m);
        if (descMatch) frontmatter.description = descMatch[1].trim();

        return frontmatter;
      } catch {
        return null;
      }
    }

    function scanDir(baseDir, type) {
      const items = [];
      try {
        const dirs = fs.readdirSync(baseDir, { withFileTypes: true });
        for (const dir of dirs) {
          if (!dir.isDirectory() && !dir.isSymbolicLink()) continue;
          const skillMdPath = path.join(baseDir, dir.name, 'SKILL.md');
          if (!fs.existsSync(skillMdPath)) continue;

          const meta = parseSkillMd(skillMdPath);
          items.push({
            id: dir.name,
            name: meta?.name || dir.name,
            description: meta?.description || '',
            version: meta?.version || '1.0.0',
            type,
            path: path.join(baseDir, dir.name),
          });
        }
      } catch {}
      return items;
    }

    const skills = scanDir(path.join(WORKFLOWS_BASE, 'skills'), 'skill');
    const agents = scanDir(path.join(WORKFLOWS_BASE, 'agents'), 'agent');

    res.json({
      success: true,
      total: skills.length + agents.length,
      skills,
      agents,
    });
  } catch (err) {
    console.error('[API] skills-registry error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ============================================================
// Device Lock API（部门主管架构 - 脚本员工设备互斥锁）
// ============================================================

/**
 * GET /api/brain/device-locks
 * 查看所有设备锁状态
 */
router.get('/device-locks', moduleRouteRateLimit, async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT device_name, locked_by, locked_at, expires_at,xmin::text AS lease_version,
              (expires_at IS NOT NULL AND expires_at < NOW()) AS expired
       FROM device_locks
       ORDER BY device_name`
    );
    res.json({ success: true, locks: rows });
  } catch (err) {
    console.error('[API] device-locks GET error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/brain/device-locks/acquire
 * 申请设备锁（单条原子 UPDATE 抢锁，无 check-then-act 竞态；语义见 device-lock-helpers.js）
 * 契约：locked_by 传 tasks 表 uuid 会参与派发对账（sweeper 按任务活跃度回收）；
 * 非 uuid 身份（手工占用如 'manual-alex'）只受 TTL 管理，不被对账秒扫。
 * body: { device_name, locked_by, ttl_minutes?, task_id?, run_id?, host? }（后三项只供旁路审计留痕，关联判定在 Brain 侧做）
 * 返回: { acquired: true, lock } 或 { acquired: false, locked_by, expires_at }
 */
router.post('/device-locks/acquire', async (req, res) => {
  try {
    const { device_name, locked_by, ttl_minutes = 30 } = req.body;
    if (!device_name || !locked_by) {
      return res.status(400).json({ success: false, error: 'device_name and locked_by are required' });
    }

    const r = await acquireDeviceLock(locked_by, device_name, ttl_minutes);
    if (r.result === 'acquired') {
      // 旁路报警（派发总闸 H，任务 865b502c）：持有者追不到 Brain 任务（执行机 crontab 经 brain-lock.sh 领锁等）
      // → 记 phone_lock 旁路事件。只告警不拦截，异步不挡抢锁回执，失败只打日志。
      const { task_id = null, run_id = null, host = null } = req.body;
      noteDeviceLockAcquire(pool, { device: device_name, owner: locked_by, taskId: task_id, runId: run_id, host })
        .catch((e) => console.warn('[API] device-locks/acquire 旁路审计失败（不影响抢锁）:', e.message));
    }
    if (r.result === 'unknown_device') {
      return res.status(404).json({ success: false, error: `Unknown device: ${device_name}` });
    }
    if (r.result === 'locked') {
      return res.json({
        acquired: false,
        locked_by: r.holder.locked_by,
        expires_at: r.holder.expires_at,
      });
    }
    res.json({ acquired: true, lock: {...r.lock,lease_version:r.lock.acquisition_version} });
  } catch (err) {
    console.error('[API] device-locks/acquire error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 可选expected_lease_version通过单条UPDATE做精确CAS，旧owner-only合同保留。
registerDeviceLockRelease(router,pool);

// 内网限流：宽松额度防误伤，同时满足 DB 访问限流要求（CodeQL js/missing-rate-limiting）
const deviceRegisterLimiter = rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: 'draft-7', legacyHeaders: false });

/**
 * POST /api/brain/device-locks/register
 * 幂等注册/更新设备（手机换宿主重注册即可；不碰锁字段）
 * body: { device_name, host?, device_type? }
 */
router.post('/device-locks/register', deviceRegisterLimiter, async (req, res) => {
  try {
    const { device_name, host = null, device_type = 'phone' } = req.body;
    if (!device_name) {
      return res.status(400).json({ success: false, error: 'device_name is required' });
    }
    const { rows } = await pool.query(
      `INSERT INTO device_locks (device_name, host, device_type)
       VALUES ($1, $2, $3)
       ON CONFLICT (device_name) DO UPDATE
         SET host = EXCLUDED.host, device_type = EXCLUDED.device_type
       RETURNING device_name, host, device_type, locked_by, expires_at`,
      [device_name, host, device_type],
    );
    res.json({ success: true, device: rows[0] });
  } catch (err) {
    console.error('[API] device-locks/register error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
