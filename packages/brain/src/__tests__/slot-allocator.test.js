/**
 * Slot Allocator Tests
 *
 * 三池 Slot 分配系统的完整单元测试:
 *   Pool A (Cecelia Reserved): 内部任务（OKR 分解、cortex RCA）
 *   Pool B (User Reserved): 有头会话 + 余量
 *   Pool C (Dynamic Task Pool): 自动派发任务，压力缩放
 *
 * 覆盖范围:
 *   - 常量导出验证
 *   - detectUserSessions: 保留会话结构
 *   - detectUserMode: absent / interactive / team 模式判定
 *   - DB 查询函数: hasPendingInternalTasks, countCeceliaInProgress, countAutoDispatchInProgress
 *   - calculateSlotBudget: 三池数学计算、压力节流、边界条件
 *   - getSlotStatus: API 格式化输出
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock child_process before importing the module
vi.mock('child_process', () => ({
  execSync: vi.fn(() => ''),
}));

// Mock executor.js
vi.mock('../executor.js', () => ({
  MAX_SEATS: 12,
  PHYSICAL_CAPACITY: 12,
  getEffectiveMaxSeats: vi.fn(() => 12),
  getBudgetCap: vi.fn(() => ({ budget: null, physical: 12, effective: 12 })),
  checkServerResources: vi.fn(() => ({
    effectiveSlots: 12,
    metrics: { max_pressure: 0.1 },
  })),
  getActiveProcessCount: vi.fn(() => 0),
}));

// Mock db.js
vi.mock('../db.js', () => ({
  default: {
    query: vi.fn(() => Promise.resolve({ rows: [{ count: '0' }] })),
  },
}));



// Mock os — 防止 os.freemem() 在全量测试 OOM 时返回低值触发背压，干扰 Backpressure 测试
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal();
  return { default: { ...actual, freemem: vi.fn(() => 8 * 1024 * 1024 * 1024) } };
});

// Mock fleet-resource-cache（防止 slot-allocator import 时触发 SSH 采集）
vi.mock('../fleet-resource-cache.js', () => ({
  getFleetStatus: vi.fn(() => []),
  getRemoteCapacity: vi.fn(() => null),
  isServerOnline: vi.fn(() => false),
  getTotalEffectiveSlots: vi.fn(() => 7),
}));

import { execSync } from 'child_process';
import { checkServerResources, getEffectiveMaxSeats, getBudgetCap } from '../executor.js';
import pool from '../db.js';
import {
  TOTAL_CAPACITY,
  CECELIA_RESERVED,
  USER_RESERVED_BASE,
  USER_PRIORITY_HEADROOM,
  BACKPRESSURE_THRESHOLD,
  BACKPRESSURE_BURST_LIMIT,
  MEMORY_PRESSURE_THRESHOLD_MB,
  _resetSlotBuffer,
  detectUserSessions,
  detectUserMode,
  hasPendingInternalTasks,
  countCeceliaInProgress,
  countAutoDispatchInProgress,
  countCodexInProgress,
  getQueueDepth,
  getCodexMaxConcurrent,
  CODEX_ACCOUNT_COUNT,
  getBackpressureState,
  calculateSlotBudget,
  getSlotStatus,
} from '../slot-allocator.js';

// ============================================================
// Constants
// ============================================================

describe('Slot Allocator Constants', () => {
  it('should export correct constants', () => {
    expect(TOTAL_CAPACITY).toBe(12);
    expect(CECELIA_RESERVED).toBe(0); // dynamic model: no static reserve
    expect(USER_RESERVED_BASE).toBe(1);
    expect(USER_PRIORITY_HEADROOM).toBe(1);
  });

  it('TOTAL_CAPACITY equals MAX_SEATS from executor', () => {
    expect(TOTAL_CAPACITY).toBe(12); // MAX_SEATS mock = 12
  });
});

// ============================================================
// detectUserSessions
// ============================================================

it('保留空会话结构，不从系统进程推断用户身份', () => {
  execSync.mockClear();
  expect(detectUserSessions()).toEqual({ headed: [], headless: [], total: 0 });
  expect(execSync).not.toHaveBeenCalled();
});

// ============================================================
// detectUserMode
// ============================================================

describe('detectUserMode', () => {
  it('should return "absent" when no headed sessions', () => {
    expect(detectUserMode({ headed: [], headless: [] })).toBe('absent');
  });

  it('should return "interactive" with 1 headed session', () => {
    expect(detectUserMode({ headed: [{ pid: 1 }], headless: [] })).toBe('interactive');
  });

  it('should return "interactive" with 2 headed sessions', () => {
    expect(detectUserMode({
      headed: [{ pid: 1 }, { pid: 2 }],
      headless: [],
    })).toBe('interactive');
  });

  it('should return "team" with 3 headed sessions', () => {
    expect(detectUserMode({
      headed: [{ pid: 1 }, { pid: 2 }, { pid: 3 }],
      headless: [],
    })).toBe('team');
  });

  it('should return "team" with 5 headed sessions', () => {
    expect(detectUserMode({
      headed: Array.from({ length: 5 }, (_, i) => ({ pid: i })),
      headless: [],
    })).toBe('team');
  });

  it('should ignore headless count for mode detection', () => {
    expect(detectUserMode({
      headed: [],
      headless: Array.from({ length: 10 }, (_, i) => ({ pid: i })),
    })).toBe('absent');
  });

  it('should handle null/undefined input', () => {
    expect(detectUserMode(null)).toBe('absent');
    expect(detectUserMode(undefined)).toBe('absent');
    expect(detectUserMode({})).toBe('absent');
  });
});

// ============================================================
// DB-backed functions
// ============================================================

describe('hasPendingInternalTasks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return true when internal tasks exist', async () => {
    pool.query.mockResolvedValue({ rows: [{ count: '2' }] });
    expect(await hasPendingInternalTasks()).toBe(true);
  });

  it('should return false when no internal tasks', async () => {
    pool.query.mockResolvedValue({ rows: [{ count: '0' }] });
    expect(await hasPendingInternalTasks()).toBe(false);
  });

  it('should return false on DB error', async () => {
    pool.query.mockRejectedValue(new Error('DB connection error'));
    expect(await hasPendingInternalTasks()).toBe(false);
  });
});

describe('countCeceliaInProgress', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return count of internal in_progress tasks', async () => {
    pool.query.mockResolvedValue({ rows: [{ count: '3' }] });
    expect(await countCeceliaInProgress()).toBe(3);
  });

  it('should return 0 on DB error', async () => {
    pool.query.mockRejectedValue(new Error('DB error'));
    expect(await countCeceliaInProgress()).toBe(0);
  });
});

describe('countAutoDispatchInProgress', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return count of auto-dispatched in_progress tasks', async () => {
    pool.query.mockResolvedValue({ rows: [{ count: '5' }] });
    expect(await countAutoDispatchInProgress()).toBe(5);
  });

  it('should reject unknown automatic-pool usage on DB error', async () => {
    pool.query.mockRejectedValue(new Error('DB error'));
    await expect(countAutoDispatchInProgress()).rejects.toThrow('ownership observation unavailable');
  });
});

describe('countCodexInProgress', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('返回正在执行的受管编程任务数', async () => {
    pool.query.mockResolvedValue({ rows: [{ count: '2' }] });
    expect(await countCodexInProgress()).toBe(2);
  });

  it('查询失败时返回未知占用', async () => {
    pool.query.mockRejectedValue(new Error('DB error'));
    expect(await countCodexInProgress()).toBeNull();
  });
});

describe('CODEX_ACCOUNT_COUNT', () => {
  it('should equal 5 (matching 5 Codex accounts)', () => {
    expect(CODEX_ACCOUNT_COUNT).toBe(5);
  });

  it('getCodexMaxConcurrent 返回函数', () => {
    expect(typeof getCodexMaxConcurrent).toBe('function');
  });
});

// ============================================================
// calculateSlotBudget — Pool Math
// ============================================================

describe('calculateSlotBudget', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetSlotBuffer();
    // Default: no processes, no pressure, no DB tasks
    execSync.mockReturnValue('');
    checkServerResources.mockReturnValue({
      effectiveSlots: 12,
      metrics: { max_pressure: 0.1 },
    });
    pool.query.mockResolvedValue({ rows: [{ count: '0' }] });
  });

  it('should return correct structure', async () => {
    const budget = await calculateSlotBudget();
    expect(budget).toHaveProperty('total');
    expect(budget).toHaveProperty('user');
    expect(budget).toHaveProperty('cecelia');
    expect(budget).toHaveProperty('taskPool');
    expect(budget).toHaveProperty('pressure');
    expect(budget).toHaveProperty('resources');
    expect(budget).toHaveProperty('dispatchAllowed');
  });

  // --- Absent mode (no user sessions) ---

  it('absent mode: user budget = 0 (no headroom when absent)', async () => {
    const budget = await calculateSlotBudget();
    expect(budget.user.mode).toBe('absent');
    expect(budget.user.budget).toBe(0); // no sessions, no headroom
    expect(budget.user.used).toBe(0);
  });

  it('absent mode: Pool C = effectiveSlots (all available)', async () => {
    // Dynamic model: absent → userReserve=0, totalRunning=0 → available = 12
    const budget = await calculateSlotBudget();
    expect(budget.cecelia.budget).toBe(0); // no static reserve
    expect(budget.taskPool.budget).toBe(12); // 12 - 0 - 0
  });

  it('absent mode: same result regardless of internal tasks', async () => {
    // Dynamic model doesn't check hasPendingInternalTasks
    const budget = await calculateSlotBudget();
    expect(budget.cecelia.budget).toBe(0);
    expect(budget.taskPool.budget).toBe(12);
  });

  // --- Pressure throttling ---

  it('should throttle Pool C by resource pressure', async () => {
    checkServerResources.mockReturnValue({
      effectiveSlots: 4, // pressure limits to 4
      metrics: { max_pressure: 0.7 },
    });

    const budget = await calculateSlotBudget();
    // absent: totalRunning=0, userReserve=0, effectiveSlots=4 → available=4
    expect(budget.taskPool.budget).toBe(4);
    expect(budget.pressure).toBe(0.7);
  });

  // --- dispatchAllowed flag ---

  it('dispatchAllowed is true when Pool C has available slots', async () => {
    const budget = await calculateSlotBudget();
    expect(budget.dispatchAllowed).toBe(true);
  });

  it('dispatchAllowed is false when effectiveSlots = 0 (extreme pressure)', async () => {
    checkServerResources.mockReturnValue({
      effectiveSlots: 0,
      metrics: { max_pressure: 1.0 },
    });

    const budget = await calculateSlotBudget();
    expect(budget.taskPool.available).toBe(0);
    expect(budget.dispatchAllowed).toBe(false);
  });
});

// ============================================================
// getSlotStatus (API format)
// ============================================================

describe('getSlotStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetSlotBuffer();
    execSync.mockReturnValue('');
    checkServerResources.mockReturnValue({
      effectiveSlots: 12,
      metrics: { max_pressure: 0.1 },
    });
    pool.query.mockResolvedValue({ rows: [{ count: '0' }] });
  });

  it('should return API-formatted status', async () => {
    const status = await getSlotStatus();
    expect(status).toHaveProperty('total_capacity', 12);
    expect(status).toHaveProperty('pools');
    expect(status.pools).toHaveProperty('user');
    expect(status.pools).toHaveProperty('cecelia');
    expect(status.pools).toHaveProperty('task_pool');
    expect(status).toHaveProperty('pressure');
    expect(status).toHaveProperty('dispatch_allowed');
    expect(status).toHaveProperty('headless_count');
    // Dual-layer capacity model
    expect(status).toHaveProperty('capacity');
    expect(status.capacity).toEqual({ budget: null, physical: 12, effective: 12 });
  });

  it('pressure 字段应包含 max 和 effective_slots', async () => {
    checkServerResources.mockReturnValue({
      effectiveSlots: 6,
      metrics: { max_pressure: 0.55 },
    });
    const status = await getSlotStatus();
    expect(status.pressure.max).toBe(0.55);
    expect(status.pressure.effective_slots).toBe(6);
  });

  it('capacity 应包含 dual-layer 容量模型', async () => {
    getBudgetCap.mockReturnValue({ budget: 8, physical: 12, effective: 8 });
    getEffectiveMaxSeats.mockReturnValue(8);
    const status = await getSlotStatus();
    expect(status.capacity).toEqual({ budget: 8, physical: 12, effective: 8 });
    // 恢复默认
    getBudgetCap.mockReturnValue({ budget: null, physical: 12, effective: 12 });
    getEffectiveMaxSeats.mockReturnValue(12);
  });
});

// ============================================================
// 边界条件测试
// ============================================================

describe('边界条件', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetSlotBuffer();
    execSync.mockReturnValue('');
    getEffectiveMaxSeats.mockReturnValue(12);
    getBudgetCap.mockReturnValue({ budget: null, physical: 12, effective: 12 });
    checkServerResources.mockReturnValue({
      effectiveSlots: 12,
      metrics: { max_pressure: 0.1 },
    });
    pool.query.mockResolvedValue({ rows: [{ count: '0' }] });
  });

  it('0 effectiveSlots（极端资源压力）: Pool C = 0, 禁止派发', async () => {
    checkServerResources.mockReturnValue({
      effectiveSlots: 0,
      metrics: { max_pressure: 1.0 },
    });
    const budget = await calculateSlotBudget();
    expect(budget.taskPool.budget).toBe(0);
    expect(budget.taskPool.available).toBe(0);
    expect(budget.dispatchAllowed).toBe(false);
  });

  it('动态容量降为最小值（2 slot）', async () => {
    getEffectiveMaxSeats.mockReturnValue(2);
    checkServerResources.mockReturnValue({
      effectiveSlots: 2,
      metrics: { max_pressure: 0.3 },
    });
    const budget = await calculateSlotBudget();
    // absent: totalRunning=0, userReserve=0 → available = 2
    expect(budget.total).toBe(2);
    expect(budget.taskPool.budget).toBe(2);
    expect(budget.dispatchAllowed).toBe(true);
    // 恢复
    getEffectiveMaxSeats.mockReturnValue(12);
  });

  it('极大容量（100 slot）: Pool C 应正确计算', async () => {
    getEffectiveMaxSeats.mockReturnValue(100);
    checkServerResources.mockReturnValue({
      effectiveSlots: 100,
      metrics: { max_pressure: 0.0 },
    });
    const budget = await calculateSlotBudget();
    // absent: totalRunning=0, userReserve=0 → available = 100
    expect(budget.total).toBe(100);
    expect(budget.taskPool.budget).toBe(100);
    // 恢复
    getEffectiveMaxSeats.mockReturnValue(12);
  });

  it('autoDispatchUsed 超过 Pool C budget 时 available 不为负', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ count: '0' }] })
      .mockResolvedValueOnce({ rows: [{ count: '13' }] });
    const budget = await calculateSlotBudget();
    expect(budget.taskPool.available).toBe(0);
    expect(budget.dispatchAllowed).toBe(false);
  });

  it('ceceliaUsed 正确反映到返回值', async () => {
    // New DB order: cecelia → autoDispatch → queueDepth → codex
    pool.query
      .mockResolvedValueOnce({ rows: [{ count: '2' }] }) // countCeceliaInProgress = 2
      .mockResolvedValueOnce({ rows: [{ count: '3' }] }) // countAutoDispatchInProgress = 3
      .mockResolvedValueOnce({ rows: [{ count: '0' }] }) // getQueueDepth
      .mockResolvedValueOnce({ rows: [{ count: '0' }] }); // countCodexInProgress

    const budget = await calculateSlotBudget();
    expect(budget.cecelia.used).toBe(2);
    expect(budget.taskPool.used).toBe(3);
  });

  it('effectiveSlots 小于 dynamicCapacity 时取 effectiveSlots', async () => {
    checkServerResources.mockReturnValue({
      effectiveSlots: 3,
      metrics: { max_pressure: 0.8 },
    });
    const budget = await calculateSlotBudget();
    // absent: totalRunning=0, userReserve=0, effectiveSlots=3 → available=3
    expect(budget.taskPool.budget).toBe(3);
  });

  it('effectiveSlots 大于 dynamicCapacity 时使用 effectiveSlots', async () => {
    checkServerResources.mockReturnValue({
      effectiveSlots: 100, // 远大于 dynamicCapacity
      metrics: { max_pressure: 0.0 },
    });
    const budget = await calculateSlotBudget();
    // absent: totalRunning=0, userReserve=0 → available = 100
    expect(budget.taskPool.budget).toBe(100);
  });

  it('DB 授权计数: ps=0 但 DB ceceliaUsed=1 + autoDispatchUsed=4 → totalRunning=5', async () => {
    // ps 检测: 0 个进程（进程标题被覆盖等原因导致遗漏）
    execSync.mockReturnValue('');
    checkServerResources.mockReturnValue({
      effectiveSlots: 12,
      metrics: { max_pressure: 0.1 },
    });
    // DB: ceceliaUsed=1, autoDispatchUsed=4 → DB 合计=5
    pool.query
      .mockResolvedValueOnce({ rows: [{ count: '1' }] })  // countCeceliaInProgress
      .mockResolvedValueOnce({ rows: [{ count: '4' }] })  // countAutoDispatchInProgress
      .mockResolvedValueOnce({ rows: [{ count: '0' }] })  // getQueueDepth
      .mockResolvedValueOnce({ rows: [{ count: '0' }] }); // countCodexInProgress
    const budget = await calculateSlotBudget();
    // totalRunning = DB: 1+4 = 5（DB 是唯一真值）
    // available = 12 - 5 - 0(absent) = 7
    expect(budget.taskPool.available).toBe(7);
    expect(budget.taskPool.budget).toBe(7 + 4); // available + autoDispatchUsed
  });

  it('无关 Claude、Codex 进程不触发团队模式，仍扣除真实在途任务', async () => {
    execSync.mockReturnValue([
      '100 300 claude claude',
      '200 300 claude claude --resume s1',
      '300 300 claude claude',
      '400 300 claude claude -p orphan',
      '500 300 codex codex app-server',
      '600 300 codex codex exec',
      '700 300 codex codex',
    ].join('\n'));
    pool.query
      .mockResolvedValueOnce({ rows: [{ count: '1' }] })
      .mockResolvedValueOnce({ rows: [{ count: '2' }] });
    const status = await getSlotStatus();
    expect(status.pools.user).toEqual({ mode: 'absent', sessions: [], budget: 0, used: 0, headroom: 0 });
    expect(status.headless_count).toBe(0);
    expect(status.pools.cecelia.used).toBe(1);
    expect(status.pools.task_pool).toEqual({ available: 9, budget: 11, used: 2 });
    expect(status.dispatch_allowed).toBe(true);
    expect(execSync).not.toHaveBeenCalled();
  });
});

// ============================================================
// calculateSlotBudget 三池模型验证
// ============================================================

describe('calculateSlotBudget 三池模型完整性', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetSlotBuffer();
    execSync.mockReturnValue('');
    checkServerResources.mockReturnValue({
      effectiveSlots: 12,
      metrics: { max_pressure: 0.1 },
    });
    pool.query.mockResolvedValue({ rows: [{ count: '0' }] });
    getEffectiveMaxSeats.mockReturnValue(12);
    getBudgetCap.mockReturnValue({ budget: null, physical: 12, effective: 12 });
  });

  it('capacity 字段应包含 physical / budget / effective', async () => {
    const budget = await calculateSlotBudget();
    expect(budget.capacity).toEqual({
      physical: 12,
      budget: null,
      effective: 12,
    });
  });

  it('budget cap 生效时 capacity.effective 应等于 budget', async () => {
    getBudgetCap.mockReturnValue({ budget: 6, physical: 12, effective: 6 });
    getEffectiveMaxSeats.mockReturnValue(6);
    const budget = await calculateSlotBudget();
    expect(budget.total).toBe(6);
    expect(budget.capacity.effective).toBe(6);
    expect(budget.capacity.budget).toBe(6);
    // 恢复
    getBudgetCap.mockReturnValue({ budget: null, physical: 12, effective: 12 });
    getEffectiveMaxSeats.mockReturnValue(12);
  });

  it('absent 模式下 headroom = 0（无需保留）', async () => {
    const budget = await calculateSlotBudget();
    // absent: userReserve=0 → headroom = 0
    expect(budget.user.headroom).toBe(0);
  });

  it('resources 字段应包含 effectiveSlots 和 maxPressure', async () => {
    checkServerResources.mockReturnValue({
      effectiveSlots: 7,
      metrics: { max_pressure: 0.42 },
    });
    const budget = await calculateSlotBudget();
    expect(budget.resources.effectiveSlots).toBe(7);
    expect(budget.resources.maxPressure).toBe(0.42);
  });

  it('三个池的预算之和不超过 total', async () => {
    execSync.mockReturnValue('100 300 claude claude\n200 300 claude claude\n');
    const budget = await calculateSlotBudget();
    const poolSum = budget.user.budget + budget.cecelia.budget + budget.taskPool.budget;
    expect(poolSum).toBeLessThanOrEqual(budget.total);
  });

  it('codex 字段包含 running/max/available，未知机器不提供容量', async () => {
    // New DB order: cecelia → autoDispatch → queueDepth → codex
    pool.query
      .mockResolvedValueOnce({ rows: [{ count: '0' }] })  // countCeceliaInProgress
      .mockResolvedValueOnce({ rows: [{ count: '0' }] })  // countAutoDispatchInProgress
      .mockResolvedValueOnce({ rows: [{ count: '0' }] })  // getQueueDepth
      .mockResolvedValueOnce({ rows: [{ count: '2' }] }); // countCodexInProgress
    const budget = await calculateSlotBudget();
    expect(budget.codex).toBeDefined();
    expect(budget.codex.max).toBe(0);
    expect(budget.codex.running).toBe(2);
    expect(budget.codex.available).toBe(false); // 未知容量不能派单
  });

  it('codex.available=false when running >= MAX_CODEX_CONCURRENT', async () => {
    // New DB order: cecelia → autoDispatch → queueDepth → codex
    pool.query
      .mockResolvedValueOnce({ rows: [{ count: '0' }] })  // countCeceliaInProgress
      .mockResolvedValueOnce({ rows: [{ count: '0' }] })  // countAutoDispatchInProgress
      .mockResolvedValueOnce({ rows: [{ count: '0' }] })  // getQueueDepth
      .mockResolvedValueOnce({ rows: [{ count: '3' }] }); // countCodexInProgress = 3 (full)
    const budget = await calculateSlotBudget();
    expect(budget.codex.running).toBe(3);
    expect(budget.codex.available).toBe(false); // 3 >= 3
  });
});

// ============================================================
// Backpressure
// ============================================================

describe('Backpressure', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetSlotBuffer();
    execSync.mockReturnValue('');
    checkServerResources.mockReturnValue({
      effectiveSlots: 12,
      metrics: { max_pressure: 0.1 },
    });
    pool.query.mockResolvedValue({ rows: [{ count: '0' }] });
  });

  it('exports BACKPRESSURE_THRESHOLD=20 and BACKPRESSURE_BURST_LIMIT=3', () => {
    expect(BACKPRESSURE_THRESHOLD).toBe(20);
    expect(BACKPRESSURE_BURST_LIMIT).toBe(3);
  });

  it('exports MEMORY_PRESSURE_THRESHOLD_MB=600', () => {
    expect(MEMORY_PRESSURE_THRESHOLD_MB).toBe(600);
  });

  describe('getBackpressureState', () => {
    // PIVOT 2026-04-18: memory_pressure now requires Brain RSS > danger,
    // not just low system-wide available memory. System-low + Brain-fine
    // downgrades to warn (memory_pressure=false).

    it('Brain RSS > danger (1.5GB) triggers memory_pressure=true (real leak)', () => {
      const state = getBackpressureState({
        queue_depth: 3,
        memory_available_mb: 2000,
        brain_rss_mb: 1600,
        system_total_mb: 16384,
      });
      expect(state.active).toBe(true);
      expect(state.memory_pressure).toBe(true);
      expect(state.queue_pressure).toBe(false);
      expect(state.override_burst_limit).toBe(3);
      expect(state.memory_health.action).toBe('halt');
    });

    it('system-low but Brain-fine: memory_pressure=false (Brain is victim, not cause)', () => {
      // This is the exact scenario from the user report:
      // system available=274MB, Brain RSS=631MB (fine) → must NOT halt.
      const state = getBackpressureState({
        queue_depth: 3,
        memory_available_mb: 274,
        brain_rss_mb: 631,
        system_total_mb: 16384,
      });
      expect(state.memory_pressure).toBe(false);
      expect(state.active).toBe(false);
      expect(state.memory_health.action).toBe('warn');
    });

    it('high queue triggers active=true regardless of memory', () => {
      const state = getBackpressureState({
        queue_depth: 25,
        memory_available_mb: 2000,
        brain_rss_mb: 500,
        system_total_mb: 16384,
      });
      expect(state.active).toBe(true);
      expect(state.queue_pressure).toBe(true);
      expect(state.memory_pressure).toBe(false);
    });

    it('normal conditions: active=false', () => {
      const state = getBackpressureState({
        queue_depth: 5,
        memory_available_mb: 2000,
        brain_rss_mb: 500,
        system_total_mb: 16384,
      });
      expect(state.active).toBe(false);
      expect(state.memory_pressure).toBe(false);
      expect(state.override_burst_limit).toBeNull();
    });

    it('system exactly at threshold: still OK (Brain fine → warn at worst)', () => {
      const state = getBackpressureState({
        queue_depth: 0,
        memory_available_mb: 600,
        brain_rss_mb: 500,
        system_total_mb: 16384,
      });
      expect(state.active).toBe(false);
      expect(state.memory_pressure).toBe(false);
    });

    it('Brain RSS warn zone (>1GB, <1.5GB): memory_pressure=false', () => {
      const state = getBackpressureState({
        queue_depth: 3,
        memory_available_mb: 2000,
        brain_rss_mb: 1200,
        system_total_mb: 16384,
      });
      expect(state.memory_pressure).toBe(false);
      expect(state.active).toBe(false);
      expect(state.memory_health.action).toBe('warn');
    });

    it('memory_available_mb undefined: skips memory check, pure queue-based', () => {
      const state = getBackpressureState({ queue_depth: 3 });
      expect(state.memory_pressure).toBe(false);
      expect(state.active).toBe(false);
    });
  });

  it('getQueueDepth returns count from DB', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ count: '7' }] });
    const depth = await getQueueDepth();
    expect(depth).toBe(7);
  });

  it('getQueueDepth returns 0 on DB error', async () => {
    pool.query.mockRejectedValueOnce(new Error('DB error'));
    const depth = await getQueueDepth();
    expect(depth).toBe(0);
  });

  it('queue_depth=9 < threshold=20: backpressure.active=false（新阈值下不再触发）', async () => {
    // New DB order: cecelia → autoDispatch → queueDepth → codex
    pool.query
      .mockResolvedValueOnce({ rows: [{ count: '0' }] }) // countCeceliaInProgress
      .mockResolvedValueOnce({ rows: [{ count: '0' }] }) // countAutoDispatchInProgress
      .mockResolvedValueOnce({ rows: [{ count: '9' }] }) // getQueueDepth = 9 (低于新阈值 20)
      .mockResolvedValueOnce({ rows: [{ count: '0' }] }); // countCodexInProgress
    const budget = await calculateSlotBudget();
    expect(budget.backpressure).toBeDefined();
    expect(budget.backpressure.queue_depth).toBe(9);
    expect(budget.backpressure.threshold).toBe(20);
    expect(budget.backpressure.active).toBe(false);
    expect(budget.backpressure.override_burst_limit).toBeNull();
  });

  it('queue_depth=3 <= threshold=20: backpressure.active=false, override_burst_limit=null', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ count: '0' }] }) // countCeceliaInProgress
      .mockResolvedValueOnce({ rows: [{ count: '0' }] }) // countAutoDispatchInProgress
      .mockResolvedValueOnce({ rows: [{ count: '3' }] }) // getQueueDepth = 3 (正常)
      .mockResolvedValueOnce({ rows: [{ count: '0' }] }); // countCodexInProgress
    const budget = await calculateSlotBudget();
    expect(budget.backpressure.queue_depth).toBe(3);
    expect(budget.backpressure.active).toBe(false);
    expect(budget.backpressure.override_burst_limit).toBeNull();
  });

  it('queue_depth=20 == threshold=20: backpressure.active=false (not strictly greater)', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ count: '0' }] }) // countCeceliaInProgress
      .mockResolvedValueOnce({ rows: [{ count: '0' }] }) // countAutoDispatchInProgress
      .mockResolvedValueOnce({ rows: [{ count: '20' }] }) // getQueueDepth = 20 (等于阈值)
      .mockResolvedValueOnce({ rows: [{ count: '0' }] }); // countCodexInProgress
    const budget = await calculateSlotBudget();
    expect(budget.backpressure.active).toBe(false);
    expect(budget.backpressure.override_burst_limit).toBeNull();
  });

  it('queue_depth=21 > threshold=20: backpressure.active=true (边界值)', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ count: '0' }] }) // countCeceliaInProgress
      .mockResolvedValueOnce({ rows: [{ count: '0' }] }) // countAutoDispatchInProgress
      .mockResolvedValueOnce({ rows: [{ count: '21' }] }) // getQueueDepth = 21 (刚超过阈值)
      .mockResolvedValueOnce({ rows: [{ count: '0' }] }); // countCodexInProgress
    const budget = await calculateSlotBudget();
    expect(budget.backpressure.active).toBe(true);
    expect(budget.backpressure.override_burst_limit).toBe(3);
  });
});

// ============================================================
// P0 Task Backpressure Bypass — whitelist + getBackpressureState({task})
// ============================================================
describe('shouldBypassBackpressure: P0 active task whitelist', () => {
  it('现役dev享有P0背压优先权', async () => {
    const { BACKPRESSURE_BYPASS_TASK_TYPES } = await import('../slot-allocator.js');
    expect(BACKPRESSURE_BYPASS_TASK_TYPES).toHaveLength(1);
    expect(new Set(BACKPRESSURE_BYPASS_TASK_TYPES)).toEqual(new Set(['dev']));
  });

  it('P0旧任务harness_task不再享有旁路特权', async () => {
    const { shouldBypassBackpressure } = await import('../slot-allocator.js');
    expect(shouldBypassBackpressure({ priority: 'P0', task_type: 'harness_task' })).toBe(false);
  });

  it('P0旧任务harness_initiative不再享有旁路特权', async () => {
    const { shouldBypassBackpressure } = await import('../slot-allocator.js');
    expect(shouldBypassBackpressure({ priority: 'P0', task_type: 'harness_initiative' })).toBe(false);
  });

  // RCA 2026-04-25 §6: Brain 自修复 PR 多为 dev 类型，必须能 bypass 才能解锁
  // "修 dispatcher 的任务被 dispatcher 卡住" 死循环。
  it('P0 dev → true (Brain 自修复不被普通队列积压拖累)', async () => {
    const { shouldBypassBackpressure } = await import('../slot-allocator.js');
    expect(shouldBypassBackpressure({ priority: 'P0', task_type: 'dev' })).toBe(true);
  });

  it('P1 dev → false (普通 dev 任务不享受 bypass)', async () => {
    const { shouldBypassBackpressure } = await import('../slot-allocator.js');
    expect(shouldBypassBackpressure({ priority: 'P1', task_type: 'dev' })).toBe(false);
  });

  it('P1 harness_task → false (priority 不匹配)', async () => {
    const { shouldBypassBackpressure } = await import('../slot-allocator.js');
    expect(shouldBypassBackpressure({ priority: 'P1', task_type: 'harness_task' })).toBe(false);
  });



  it('P0 research → false (普通研究任务不享背压旁路)', async () => {
    const { shouldBypassBackpressure } = await import('../slot-allocator.js');
    expect(shouldBypassBackpressure({ priority: 'P0', task_type: 'research' })).toBe(false);
  });

  it('null/undefined/empty task → false', async () => {
    const { shouldBypassBackpressure } = await import('../slot-allocator.js');
    expect(shouldBypassBackpressure(null)).toBe(false);
    expect(shouldBypassBackpressure(undefined)).toBe(false);
    expect(shouldBypassBackpressure({})).toBe(false);
  });
});

describe('getBackpressureState: task bypass behavior', () => {
  it('queue_depth=200 + P0 harness_task → 旧任务不享背压豁免', async () => {
    const { getBackpressureState } = await import('../slot-allocator.js');
    const state = getBackpressureState({
      queue_depth: 200,
      task: { priority: 'P0', task_type: 'harness_task' },
    });
    expect(state.active).toBe(true);
    expect(state.override_burst_limit).toBe(3);
    expect(state.queue_depth).toBe(200);
  });

  // RCA §6 回归：P0 dev 在 queue 满时也必须能跳过 burst limit。
  it('queue_depth=200 + P0 dev → active=false, override_burst_limit=null (Brain 自修复解锁)', async () => {
    const { getBackpressureState } = await import('../slot-allocator.js');
    const state = getBackpressureState({
      queue_depth: 200,
      task: { priority: 'P0', task_type: 'dev' },
    });
    expect(state.active).toBe(false);
    expect(state.override_burst_limit).toBeNull();
    expect(state.bypassed).toBe(true);
  });

  it('queue_depth=200 + P1 research → active=true, override_burst_limit=3', async () => {
    const { getBackpressureState } = await import('../slot-allocator.js');
    const state = getBackpressureState({
      queue_depth: 200,
      task: { priority: 'P1', task_type: 'research' },
    });
    expect(state.active).toBe(true);
    expect(state.override_burst_limit).toBe(3);
    expect(state.bypassed).toBeUndefined();
  });

  it('queue_depth=200 不传 task → active=true, override_burst_limit=3 (默认行为不变)', async () => {
    const { getBackpressureState } = await import('../slot-allocator.js');
    const state = getBackpressureState({ queue_depth: 200 });
    expect(state.active).toBe(true);
    expect(state.override_burst_limit).toBe(3);
  });


});

describe('dispatch-helpers: bypass marker on candidates', () => {
  it('shouldBypassBackpressure 可被 dispatch-helpers 引用（合同测试）', async () => {
    const fs = await import('fs');
    const src = fs.readFileSync(
      new URL('../dispatch-helpers.js', import.meta.url),
      'utf8'
    );
    expect(src).toContain('shouldBypassBackpressure');
    expect(src).toContain('_bypass_backpressure');
  });
});

// ── 2026-09-13 调度器模式容量来源分流（handoff 202609131958 next_steps#1）──
// 闸 CECELIA_LOCAL_EXECUTION_ENABLED=false（us-vps 纯调度器）时本机不执行任务，
// 派发容量必须取 fleet worker 聚合（getTotalEffectiveSlots），而不是被 openclaw
// 邻居污染的本机 checkServerResources（其 effectiveSlots 恒 0 → tick 永不派发）。
// 闸缺省/true（MMV 执行机模式）保持本机来源，行为零变化。
describe('calculateSlotBudget — 调度器模式容量来源分流', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetSlotBuffer();
    execSync.mockReturnValue('');
    pool.query.mockResolvedValue({ rows: [{ count: '0' }] });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('闸=false：本机 effectiveSlots=0 也照常用 fleet 聚合派发', async () => {
    vi.stubEnv('CECELIA_LOCAL_EXECUTION_ENABLED', 'false');
    checkServerResources.mockReturnValue({
      effectiveSlots: 0, // 调度器本机被邻居压成 0——不得影响派发
      metrics: { max_pressure: 0.95 },
    });
    const budget = await calculateSlotBudget();
    expect(budget.resources.effectiveSlots).toBe(7); // fleet 聚合 mock 值
    expect(budget.taskPool.available).toBeGreaterThan(0);
    expect(budget.dispatchAllowed).toBe(true);
  });

  it('闸缺省：仍用本机 checkServerResources（执行机模式零变化）', async () => {
    checkServerResources.mockReturnValue({
      effectiveSlots: 12,
      metrics: { max_pressure: 0.1 },
    });
    const budget = await calculateSlotBudget();
    expect(budget.resources.effectiveSlots).toBe(12);
  });

  it('闸=false 但 fleet 聚合也为 0（全 worker 离线）→ 不派发（fail-closed）', async () => {
    vi.stubEnv('CECELIA_LOCAL_EXECUTION_ENABLED', 'false');
    const { getTotalEffectiveSlots } = await import('../fleet-resource-cache.js');
    getTotalEffectiveSlots.mockReturnValue(0);
    checkServerResources.mockReturnValue({ effectiveSlots: 12, metrics: { max_pressure: 0.1 } });
    const budget = await calculateSlotBudget();
    expect(budget.dispatchAllowed).toBe(false);
  });
});

describe('代码运行不记入 AI 池',()=>{
 it('运行中的正规代码由脚本host计数，AI计数排除同一正式代码合同',async()=>{
  vi.clearAllMocks();pool.query.mockResolvedValue({rows:[{count:'0'}]});
  await countAutoDispatchInProgress();const sql=pool.query.mock.calls[0][0];
  expect(sql).toContain("runtime_requires_llm");expect(sql).toContain("workflow.status = 'active'");
 });
});
