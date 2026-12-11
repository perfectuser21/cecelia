/**
 * Tests for alertness/metrics.js
 * 指标收集器
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// vi.hoisted 确保在 mock factory 中可用
const mockConnect = vi.hoisted(() => vi.fn());
const mockRelease = vi.hoisted(() => vi.fn());
const mockClientQuery = vi.hoisted(() => vi.fn());

// Mock os
const mockLoadavg = vi.hoisted(() => vi.fn(() => [1.0]));
const mockCpus = vi.hoisted(() => vi.fn(() => [1, 2, 3, 4])); // 4核

const mockGetPoolHealth = vi.hoisted(() => vi.fn(() => ({ total: 0, idle: 0, waiting: 0, activeCount: 0 })));

vi.mock('../../db.js', () => ({
  default: { connect: mockConnect },
  getPoolHealth: mockGetPoolHealth
}));

vi.mock('os', () => ({
  default: {
    loadavg: mockLoadavg,
    cpus: mockCpus
  }
}));

let collectMetrics;
let recordOperation;
let recordTickTime;
let calculateHealthScore;
let getRecentMetrics;

describe('alertness/metrics', () => {
  beforeEach(async () => {
    vi.clearAllMocks();

    mockRelease.mockImplementation(() => {});
    mockClientQuery.mockResolvedValue({ rows: [{ total: '0', groups: [] }], rowCount: 1 });
    mockConnect.mockResolvedValue({
      query: mockClientQuery,
      release: mockRelease
    });

    vi.resetModules();

    vi.mock('../../db.js', () => ({
      default: { connect: mockConnect },
      getPoolHealth: mockGetPoolHealth
    }));
    vi.mock('os', () => ({
      default: {
        loadavg: mockLoadavg,
        cpus: mockCpus
      }
    }));

    const mod = await import('../../alertness/metrics.js');
    collectMetrics = mod.collectMetrics;
    recordOperation = mod.recordOperation;
    recordTickTime = mod.recordTickTime;
    calculateHealthScore = mod.calculateHealthScore;
    getRecentMetrics = mod.getRecentMetrics;
  });

  afterEach(() => {
    vi.resetModules();
  });

  // ============================================================
  // collectMetrics
  // ============================================================

  describe('collectMetrics', () => {
    it('返回包含5种指标的对象', async () => {
      mockClientQuery.mockResolvedValue({ rows: [{ total: '0', groups: [] }], rowCount: 1 });
      const metrics = await collectMetrics();
      expect(metrics).toHaveProperty('memory');
      expect(metrics).toHaveProperty('cpu');
      expect(metrics).toHaveProperty('responseTime');
      expect(metrics).toHaveProperty('errorRate');
      expect(metrics).toHaveProperty('queueDepth');
    });

    it('每个指标包含 value/status/unit/timestamp', async () => {
      mockClientQuery.mockResolvedValue({ rows: [{ total: '0', groups: [] }], rowCount: 1 });
      const metrics = await collectMetrics();
      for (const [key, metric] of Object.entries(metrics)) {
        expect(metric).toHaveProperty('value');
        expect(metric).toHaveProperty('status');
        expect(metric).toHaveProperty('unit');
        expect(metric).toHaveProperty('timestamp');
      }
    });

    it('内存指标 value 为正数（RSS MB）', async () => {
      mockClientQuery.mockResolvedValue({ rows: [{ total: '0', groups: [] }], rowCount: 1 });
      const metrics = await collectMetrics();
      expect(typeof metrics.memory.value).toBe('number');
      expect(metrics.memory.value).toBeGreaterThanOrEqual(0);
      expect(metrics.memory.unit).toBe('MB');
    });

    it('CPU 指标单位为 %', async () => {
      mockClientQuery.mockResolvedValue({ rows: [{ total: '0', groups: [] }], rowCount: 1 });
      const metrics = await collectMetrics();
      expect(metrics.cpu.unit).toBe('%');
      expect(typeof metrics.cpu.value).toBe('number');
    });

    it('CPU status 根据阈值正确分级', async () => {
      // 首次自身 CPU 采样保守取 0；全机 loadavg 仅保留为压力观测。
      mockLoadavg.mockReturnValue([0.4]);
      mockCpus.mockReturnValue([1, 2, 3, 4]);
      mockClientQuery.mockResolvedValue({ rows: [{ total: '0', groups: [] }], rowCount: 1 });
      const metrics = await collectMetrics();
      expect(metrics.cpu.status).toBe('normal');
    });

    it('队列深度来自 DB 查询', async () => {
      mockClientQuery.mockResolvedValueOnce({ rows: [{ total: '25', groups: [{ task_type: 'research', count: '25' }] }] });
      const metrics = await collectMetrics();
      expect(metrics.queueDepth.value).toBe(25);
    });

    it('DB 错误时队列深度返回 0', async () => {
      // mockConnect 使内部 client.query 抛出错误
      mockConnect.mockResolvedValue({
        query: vi.fn().mockRejectedValue(new Error('DB error')),
        release: mockRelease
      });
      const metrics = await collectMetrics();
      expect(metrics.queueDepth.value).toBe(0);
    });

    it('采集故障时保留上次队列压力，不把故障当成恢复', async () => {
      mockClientQuery.mockResolvedValueOnce({ rows: [{ total: '65', groups: [{ task_type: 'research', count: '65' }] }] });
      expect((await collectMetrics()).queueDepth.status).toBe('danger');
      mockClientQuery.mockRejectedValueOnce(new Error('query unavailable'));
      expect((await collectMetrics()).queueDepth).toMatchObject({ value: 65, total: 65, status: 'danger' });
    });

    it('数据库连接失败向告警评估抛出异常', async () => {
      mockConnect.mockRejectedValueOnce(new Error('DB unavailable'));
      await expect(collectMetrics()).rejects.toThrow('DB unavailable');
    });

    it('错误率基于 operationHistory', async () => {
      mockClientQuery.mockResolvedValue({ rows: [{ total: '0', groups: [] }], rowCount: 1 });
      // 先记录一些操作
      recordOperation(true, 'op1');
      recordOperation(false, 'op2');
      recordOperation(true, 'op3');
      recordOperation(false, 'op4');
      // 4个操作，2个失败 → 50%
      const metrics = await collectMetrics();
      expect(metrics.errorRate.value).toBe(50);
      expect(metrics.errorRate.unit).toBe('%');
    });

    it('无操作历史时错误率为 0', async () => {
      mockClientQuery.mockResolvedValue({ rows: [{ total: '0', groups: [] }], rowCount: 1 });
      const metrics = await collectMetrics();
      expect(metrics.errorRate.value).toBe(0);
    });

    it('更新缓存（getRecentMetrics 返回最新值）', async () => {
      mockClientQuery.mockResolvedValue({ rows: [{ total: '5', groups: [{ task_type: 'research', count: '5' }] }], rowCount: 1 });
      await collectMetrics();
      const cached = getRecentMetrics();
      expect(cached).toHaveProperty('memory');
      expect(cached).toHaveProperty('cpu');
    });
  });

  // ============================================================
  // recordOperation
  // ============================================================

  describe('recordOperation', () => {
    it('记录成功操作', () => {
      expect(() => recordOperation(true, 'test_op')).not.toThrow();
    });

    it('记录失败操作', () => {
      expect(() => recordOperation(false, 'failed_op')).not.toThrow();
    });

    it('操作默认名称为 unknown', () => {
      expect(() => recordOperation(true)).not.toThrow();
    });

    it('超过上限时移除旧记录（不无限增长）', async () => {
      mockClientQuery.mockResolvedValue({ rows: [{ total: '0', groups: [] }], rowCount: 1 });
      // 添加 15 个操作（上限 10）
      for (let i = 0; i < 15; i++) {
        recordOperation(i % 2 === 0);
      }
      const metrics = await collectMetrics();
      // 最新 10 个是序号 5..14：5 次成功、5 次失败。
      expect(metrics.errorRate).toMatchObject({ total: 10, failed: 5, value: 50 });
    });
  });

  // ============================================================
  // recordTickTime
  // ============================================================

  describe('recordTickTime', () => {
    it('记录 tick 执行时间', () => {
      expect(() => recordTickTime(1500)).not.toThrow();
    });

    it('超过上限时移除旧记录', async () => {
      mockClientQuery.mockResolvedValue({ rows: [{ total: '0', groups: [] }], rowCount: 1 });
      // 添加 15 个 tick 时间（上限 10）
      for (let i = 0; i < 15; i++) {
        recordTickTime(1000 + i * 100);
      }
      const metrics = await collectMetrics();
      expect(metrics.responseTime).toMatchObject({ samples: 10, value: 1950 });
    });

    it('多次记录后响应时间为平均值', async () => {
      mockClientQuery.mockResolvedValue({ rows: [{ total: '0', groups: [] }], rowCount: 1 });
      recordTickTime(1000);
      recordTickTime(3000);
      const metrics = await collectMetrics();
      // 平均 = (1000 + 3000) / 2 = 2000
      expect(metrics.responseTime.value).toBe(2000);
    });
  });

  // ============================================================
  // calculateHealthScore
  // ============================================================

  describe('calculateHealthScore', () => {
    it('全部 normal 时返回 100', () => {
      const metrics = {
        memory: { status: 'normal' },
        cpu: { status: 'normal' },
        responseTime: { status: 'normal' },
        errorRate: { status: 'normal' },
        queueDepth: { status: 'normal' }
      };
      const score = calculateHealthScore(metrics);
      expect(score).toBe(100);
    });

    it('全部 danger 时返回 0', () => {
      const metrics = {
        memory: { status: 'danger' },
        cpu: { status: 'danger' },
        responseTime: { status: 'danger' },
        errorRate: { status: 'danger' },
        queueDepth: { status: 'danger' }
      };
      const score = calculateHealthScore(metrics);
      expect(score).toBe(0);
    });

    it('全部 warning 时返回 50', () => {
      const metrics = {
        memory: { status: 'warning' },
        cpu: { status: 'warning' },
        responseTime: { status: 'warning' },
        errorRate: { status: 'warning' },
        queueDepth: { status: 'warning' }
      };
      const score = calculateHealthScore(metrics);
      expect(score).toBe(50);
    });

    it('缺少指标时按有效指标计算', () => {
      const metrics = {
        memory: { status: 'normal' },
        cpu: { status: 'danger' }
      };
      const score = calculateHealthScore(metrics);
      expect(score).toBe(25);
    });

    it('空对象时返回 0', () => {
      const score = calculateHealthScore({});
      expect(score).toBe(0);
    });

    it('返回整数（已 Math.round）', () => {
      const metrics = {
        memory: { status: 'normal' },
        cpu: { status: 'warning' },
        responseTime: { status: 'normal' },
        errorRate: { status: 'danger' },
        queueDepth: { status: 'normal' }
      };
      const score = calculateHealthScore(metrics);
      expect(score).toBe(68);
    });
  });

  // ============================================================
  // getRecentMetrics
  // ============================================================

  describe('getRecentMetrics', () => {
    it('初始返回有效的缓存对象', () => {
      const cached = getRecentMetrics();
      expect(cached).toBeDefined();
      expect(typeof cached).toBe('object');
    });

    it('collectMetrics 后缓存被更新', async () => {
      mockClientQuery.mockResolvedValue({ rows: [{ total: '42', groups: [{ task_type: 'research', count: '42' }] }], rowCount: 1 });
      await collectMetrics();
      const cached = getRecentMetrics();
      expect(cached).toHaveProperty('queueDepth');
      expect(cached.queueDepth.value).toBe(42);
    });
  });

  // ============================================================
  // THRESHOLDS 常量
  // ============================================================

  describe('THRESHOLDS', () => {
    it('包含所有指标阈值定义', async () => {
      const mod = await import('../../alertness/metrics.js');
      const { THRESHOLDS } = mod.default;
      expect(THRESHOLDS).toHaveProperty('memory');
      expect(THRESHOLDS).toHaveProperty('cpu');
      expect(THRESHOLDS).toHaveProperty('responseTime');
      expect(THRESHOLDS).toHaveProperty('errorRate');
      expect(THRESHOLDS).toHaveProperty('queueDepth');
    });

    it('每个阈值包含 normal/warning/danger', async () => {
      const mod = await import('../../alertness/metrics.js');
      const { THRESHOLDS } = mod.default;
      for (const [key, threshold] of Object.entries(THRESHOLDS)) {
        expect(threshold).toHaveProperty('normal');
        expect(threshold).toHaveProperty('warning');
        expect(threshold).toHaveProperty('danger');
        // 递增关系
        expect(threshold.normal).toBeLessThan(threshold.warning);
        expect(threshold.warning).toBeLessThan(threshold.danger);
      }
    });
  });

  describe('旧路径迁入：真实采样后的阈值与历史语义', () => {
    afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

    it.each([[199, 'normal'], [200, 'warning'], [299, 'warning'], [300, 'danger']])(
      'RSS=%sMB 经 collectMetrics 判为 %s', async (rss, expected) => {
        vi.spyOn(process, 'memoryUsage').mockReturnValue({ rss: rss * 1024 * 1024, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 });
        mockClientQuery.mockResolvedValue({ rows: [{ total: '0', groups: [] }], rowCount: 1 });
        const metrics = await collectMetrics();
        expect(metrics.memory).toMatchObject({ value: rss, status: expected, unit: 'MB' });
      },
    );

    it.each([[49, 'normal'], [50, 'warning'], [79, 'warning'], [80, 'danger']])(
      '自身 CPU=%s%% 经增量采样和平滑后判为 %s', async (cpu, expected) => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
        let user = 0;
        vi.spyOn(process, 'cpuUsage').mockImplementation(() => ({ user, system: 0 }));
        mockClientQuery.mockResolvedValue({ rows: [{ total: '0', groups: [] }], rowCount: 1 });
        await collectMetrics(); // 首采样只建立增量基线
        let metrics;
        for (let sample = 0; sample < 3; sample++) {
          await vi.advanceTimersByTimeAsync(1000);
          user += cpu * 10000; // 一秒内 cpu% 的微秒数，独立输入原始 OS 计数
          metrics = await collectMetrics();
        }
        expect(metrics.cpu).toMatchObject({ value: cpu, raw: cpu, status: expected });
      },
    );

    it('429 限流不计入失败率，真正的 500 失败仍计入', async () => {
      recordOperation(false, 'limited', { statusCode: 429 });
      recordOperation(true, 'success');
      recordOperation(false, 'failed', { statusCode: 500 });
      mockClientQuery.mockResolvedValue({ rows: [{ total: '0', groups: [] }], rowCount: 1 });
      expect((await collectMetrics()).errorRate).toMatchObject({ total: 2, failed: 1, value: 50 });
    });
  });

});
