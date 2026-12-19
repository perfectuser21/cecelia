/**
 * Alertness Metrics - 指标收集器
 *
 * 收集 5 种核心指标：
 * 1. 内存（RSS）
 * 2. CPU 使用率
 * 3. 响应时间
 * 4. 错误率
 * 5. 队列深度
 */

import os from 'os';
import pool, { getPoolHealth } from '../db.js';
import { evaluateCpuHealth } from '../platform-utils.js';
import { tickTaskOwnershipSql } from '../lib/tick-task-ownership.js';
import { TICK_DISPATCH_EXCLUDED, isRetiredDevelopmentTask } from '../lib/task-type-registry.js';
import { unresolvedNativeAgentSql } from '../device-lock-helpers.js';

// ============================================================
// 阈值定义
// ============================================================

const THRESHOLDS = {
  memory: {
    normal: 150,    // < 150MB
    warning: 200,   // 150-200MB
    danger: 300     // > 300MB
  },
  cpu: {
    normal: 30,     // < 30%
    warning: 50,    // 30-50%
    danger: 80      // > 80%
  },
  responseTime: {
    normal: 2000,   // < 2s
    warning: 5000,  // 2-5s
    danger: 10000   // > 10s
  },
  errorRate: {
    normal: 10,     // < 10%
    warning: 30,    // 10-30%
    danger: 50      // > 50%
  },
  queueDepth: {
    normal: 10,     // < 10
    warning: 20,    // 10-20
    danger: 50      // > 50
  },
  poolWaiting: {
    normal: 2,      // < 2 waiting connections
    warning: 5,     // 2-5 waiting
    danger: 10      // > 10 waiting
  }
};

// ============================================================
// 指标缓存
// ============================================================

let metricsCache = {
  memory: { value: 0, status: 'normal', timestamp: Date.now() },
  cpu: { value: 0, status: 'normal', timestamp: Date.now() },
  responseTime: { value: 0, status: 'normal', timestamp: Date.now() },
  errorRate: { value: 0, status: 'normal', timestamp: Date.now() },
  queueDepth: { value: 0, status: 'normal', timestamp: Date.now() },
  poolHealth: { waiting: 0, idle: 0, total: 0, activeCount: 0, status: 'normal', timestamp: Date.now() }
};

// 响应时间历史（用于计算平均值）
let responseTimeHistory = [];
const MAX_RESPONSE_HISTORY = 10;

// 操作历史（用于计算错误率）
let operationHistory = [];
const MAX_OPERATION_HISTORY = 10;

// CPU 使用历史（用于平滑波动）
let cpuHistory = [];
const MAX_CPU_HISTORY = 3;

// ============================================================
// 指标收集
// ============================================================

/**
 * 收集所有指标
 */
export async function collectMetrics() {
  const metrics = {};

  // 1. 内存指标
  metrics.memory = collectMemoryMetric();

  // 2. CPU 指标
  metrics.cpu = collectCPUMetric();

  // 3. 响应时间
  metrics.responseTime = await collectResponseTimeMetric();

  // 4. 错误率
  metrics.errorRate = collectErrorRateMetric();

  // 5. 队列深度
  metrics.queueDepth = await collectQueueDepthMetric();

  // 6. DB 连接池健康（R3）
  metrics.poolHealth = collectPoolHealthMetric();

  // 更新缓存
  metricsCache = metrics;

  return metrics;
}

/**
 * 收集内存指标
 */
function collectMemoryMetric() {
  const memUsage = process.memoryUsage();
  const rssMB = Math.round(memUsage.rss / 1024 / 1024);

  const status = getThresholdStatus(rssMB, THRESHOLDS.memory);

  return {
    value: rssMB,
    status,
    unit: 'MB',
    timestamp: Date.now()
  };
}

/**
 * 收集 CPU 指标
 */
// Brain 自身 CPU 采样态（本模块自持，不与 platform-utils 的 executor 单例采样器
// 共享——两个消费方交错调同一单例会互相缩短对方的采样窗口）
let _prevCpuUsage = null;
let _prevCpuSampleMs = null;

function sampleOwnCpuPct() {
  const nowMs = Date.now();
  const usage = process.cpuUsage();
  if (!_prevCpuUsage) {
    _prevCpuUsage = usage;
    _prevCpuSampleMs = nowMs;
    return null;
  }
  const elapsedMs = nowMs - _prevCpuSampleMs;
  const deltaUs = (usage.user - _prevCpuUsage.user) + (usage.system - _prevCpuUsage.system);
  _prevCpuUsage = usage;
  _prevCpuSampleMs = nowMs;
  if (elapsedMs <= 0) return null;
  return Math.round((deltaUs / 1000 / elapsedMs) * 100);
}

function collectCPUMetric() {
  const loadAvg = os.loadavg()[0]; // 1分钟负载均值（全机——Docker 不隔离 /proc/loadavg）
  const cpuCount = os.cpus().length;
  const systemPressurePct = Math.round((loadAvg / cpuCount) * 100);

  // 2026-09-13 生产实锤（与 PR#5290 executor 同病同修）：us-vps 上 openclaw
  // 邻居把全机 loadavg 顶到 200%+ 而 Brain 自身只有 0-5%，旧实现把邻居负载
  // 报成自己的 HIGH_LOAD → Escalation 升到 emergency_brake 把调度器自己刹停。
  // 语义修正：报警器官测的是 Brain 自己的病——value 取 Brain 进程自身 CPU；
  // 全机压力保留为观测字段 system_pressure_pct，不参与阈值判定。
  const brainCpuPct = sampleOwnCpuPct();
  const verdict = evaluateCpuHealth({
    brain_cpu_pct: brainCpuPct ?? 0,
    system_cpu_pressure: cpuCount > 0 ? loadAvg / cpuCount : 0,
  });
  // 首采样无增量（null）→ 保守取 0（fail-open：宁可少报一拍不误刹）
  const cpuPercent = brainCpuPct ?? 0;

  // 添加到历史，用于平滑
  cpuHistory.push(cpuPercent);
  if (cpuHistory.length > MAX_CPU_HISTORY) {
    cpuHistory.shift();
  }

  // 使用移动平均平滑波动
  const smoothedCpu = Math.round(
    cpuHistory.reduce((a, b) => a + b, 0) / cpuHistory.length
  );

  const status = getThresholdStatus(smoothedCpu, THRESHOLDS.cpu);

  return {
    value: smoothedCpu,
    status,
    unit: '%',
    raw: cpuPercent,
    loadAvg,
    system_pressure_pct: systemPressurePct,
    cpu_health_action: verdict.action,
    timestamp: Date.now()
  };
}

/**
 * 收集响应时间指标
 */
async function collectResponseTimeMetric() {
  // tick_history 从未有写入方（空表，迁移 482 删除）；响应时间历史目前无数据源，保持原行为（空历史 → 0）。

  // 计算平均响应时间
  const avgResponseTime = responseTimeHistory.length > 0
    ? Math.round(responseTimeHistory.reduce((a, b) => a + b, 0) / responseTimeHistory.length)
    : 0;

  const status = getThresholdStatus(avgResponseTime, THRESHOLDS.responseTime);

  return {
    value: avgResponseTime,
    status,
    unit: 'ms',
    samples: responseTimeHistory.length,
    timestamp: Date.now()
  };
}

/**
 * 收集错误率指标
 */
function collectErrorRateMetric() {
  // 计算最近操作的错误率
  const totalOperations = operationHistory.length;
  const failedOperations = operationHistory.filter(op => !op.success).length;

  const errorRate = totalOperations > 0
    ? Math.round((failedOperations / totalOperations) * 100)
    : 0;

  const status = getThresholdStatus(errorRate, THRESHOLDS.errorRate);

  return {
    value: errorRate,
    status,
    unit: '%',
    failed: failedOperations,
    total: totalOperations,
    timestamp: Date.now()
  };
}

/**
 * 收集队列深度指标
 */
async function collectQueueDepthMetric() {
  const { eligible, total, tickDemand } = await getQueueDepth();
  const status = getThresholdStatus(eligible, THRESHOLDS.queueDepth);

  return {
    value: eligible,
    tickDemand,
    tickDemandStatus: getThresholdStatus(tickDemand, THRESHOLDS.queueDepth),
    total,
    totalStatus: getThresholdStatus(total, THRESHOLDS.queueDepth),
    status,
    unit: 'tasks',
    timestamp: Date.now()
  };
}

/**
 * 收集 DB 连接池健康指标（R3）
 * waiting > 5 或 idle === 0 时告警
 */
function collectPoolHealthMetric() {
  try {
    const health = getPoolHealth();
    // waiting > THRESHOLDS.poolWaiting.danger → danger
    // waiting > THRESHOLDS.poolWaiting.warning → warning
    // idle === 0 且 total > 0 → warning（所有连接都被占用）
    let status = 'normal';
    if (health.waiting >= THRESHOLDS.poolWaiting.danger) {
      status = 'danger';
    } else if (health.waiting >= THRESHOLDS.poolWaiting.warning || (health.idle === 0 && health.total > 0)) {
      status = 'warning';
    }

    if (status !== 'normal') {
      console.warn(`[Metrics] DB pool health ${status}: waiting=${health.waiting} idle=${health.idle} total=${health.total}`);
    }

    return {
      value: health.waiting,    // waiting 连接数作为主指标值（与其他指标结构对齐）
      unit: 'connections',
      waiting: health.waiting,
      idle: health.idle,
      total: health.total,
      activeCount: health.activeCount,
      status,
      timestamp: Date.now(),
    };
  } catch (error) {
    console.error('[Metrics] Failed to get pool health:', error);
    return { value: 0, unit: 'connections', waiting: 0, idle: 0, total: 0, activeCount: 0, status: 'normal', timestamp: Date.now() };
  }
}

// ============================================================
// 辅助函数
// ============================================================

/**
 * 获取阈值状态
 */
function getThresholdStatus(value, thresholds) {
  if (value >= thresholds.danger) return 'danger';
  if (value >= thresholds.warning) return 'warning';
  return 'normal';
}

/**
 * 获取队列深度
 */
async function getQueueDepth() {
  const client = await pool.connect();
  try {
    const result = await client.query(`
      WITH candidates AS (
        SELECT t.task_type,
               (t.payload->>'coding_workflow' IN ('true', 't')) IS TRUE AS coding_workflow,
               (t.payload->>'harness_mode' IN ('true', 't')) IS TRUE AS harness_mode,
               (t.payload->'kernel_continuation' = 'true'::jsonb) IS TRUE AS kernel_continuation,
               COUNT(*) FILTER (WHERE t.status = 'queued') AS count,
               COUNT(*) AS tick_count
        FROM tasks t
        WHERE t.status IN ('queued', 'pending') AND ${tickTaskOwnershipSql('t', 1)}
          AND t.payload->>'commander_protocol' IS DISTINCT FROM 'commander-v2'
          AND t.payload->>'commander_protocol' IS DISTINCT FROM 'commander-foundation-v1'
          AND NOT ${unresolvedNativeAgentSql('t.id::text')}
        GROUP BY 1, 2, 3, 4
      )
      SELECT (SELECT COUNT(*) FROM tasks WHERE status IN ('queued', 'pending')) AS total,
             COALESCE(jsonb_agg(to_jsonb(candidates)), '[]'::jsonb) AS groups
      FROM candidates
    `, [[...TICK_DISPATCH_EXCLUDED]]);
    const { total, groups } = result.rows[0];
    // 同一快照保留全量与含 pending 的 Tick 需求，只有 queued 候选参与拥塞判定。
    let eligible = 0, tickDemand = 0;
    for (const row of groups) {
      if (isRetiredDevelopmentTask({ task_type: row.task_type, payload: row })) continue;
      eligible += Number(row.count);
      tickDemand += Number(row.tick_count ?? row.count);
    }
    return { eligible, tickDemand, total: Number(total) };
  } catch (error) {
    console.error('[Metrics] Failed to get queue depth:', error);
    const { value, tickDemand, total } = metricsCache.queueDepth;
    return { eligible: value, tickDemand: tickDemand ?? value, total: total ?? value };
  } finally {
    client.release();
  }
}

// ============================================================
// 操作记录
// ============================================================

/**
 * 记录操作结果（用于计算错误率）
 * @param {boolean} success - 操作是否成功
 * @param {string} operation - 操作名称
 * @param {Object} [options] - 可选参数
 * @param {number} [options.statusCode] - HTTP 状态码，429 不计入错误率
 */
export function recordOperation(success, operation = 'unknown', options = {}) {
  // API 429 (Too Many Requests) 是正常限流，不算 alertness 异常
  // 跳过记录，不计入 error_rate 指标
  if (options.statusCode === 429) {
    return;
  }

  operationHistory.push({
    success,
    operation,
    timestamp: Date.now()
  });

  if (operationHistory.length > MAX_OPERATION_HISTORY) {
    operationHistory.shift();
  }
}

/**
 * 记录 Tick 执行时间
 */
export function recordTickTime(durationMs) {
  responseTimeHistory.push(durationMs);
  if (responseTimeHistory.length > MAX_RESPONSE_HISTORY) {
    responseTimeHistory.shift();
  }
}

// ============================================================
// 指标分析
// ============================================================

/**
 * 计算综合健康分数（0-100）
 */
export function calculateHealthScore(metrics) {
  const weights = {
    memory: 0.25,
    cpu: 0.25,
    responseTime: 0.20,
    errorRate: 0.20,
    queueDepth: 0.10
    // poolHealth 不参与健康分数（独立告警，不改变现有权重体系）
  };

  let totalScore = 0;

  for (const [key, weight] of Object.entries(weights)) {
    const metric = metrics[key];
    if (!metric) continue;

    // 将状态转换为分数
    let score = 100;
    if (metric.status === 'warning') score = 50;
    if (metric.status === 'danger') score = 0;

    totalScore += score * weight;
  }

  return Math.round(totalScore);
}

/**
 * 获取最近的指标
 */
export function getRecentMetrics() {
  return metricsCache;
}

// ============================================================
// 导出
// ============================================================

export default {
  collectMetrics,
  calculateHealthScore,
  getRecentMetrics,
  recordOperation,
  recordTickTime,
  THRESHOLDS
};