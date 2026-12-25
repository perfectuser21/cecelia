import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('child_process', () => ({ execSync: vi.fn(() => '') }));
vi.mock('../executor.js', () => ({
  MAX_SEATS: 12, PHYSICAL_CAPACITY: 12,
  getEffectiveMaxSeats: () => 12,
  getBudgetCap: () => ({ physical: 12, effective: 12 }),
  checkServerResources: vi.fn(() => ({ effectiveSlots: 12, metrics: { max_pressure: 0.1 } })),
  getActiveProcessCount: () => 0,
}));
vi.mock('../db.js', () => ({ default: { query: vi.fn(async () => ({ rows: [{ count: '0' }] })) } }));
vi.mock('../fleet-resource-cache.js', () => ({
  getFleetStatus: () => [], getRemoteCapacity: vi.fn(() => null), getTotalEffectiveSlots: vi.fn(() => 12),
}));
import { execSync } from 'child_process';
import pool from '../db.js';
import { checkServerResources } from '../executor.js';
import { getRemoteCapacity, getTotalEffectiveSlots } from '../fleet-resource-cache.js';
import { calculateSlotBudget, getCodexMaxConcurrent, _resetSlotBuffer } from '../slot-allocator.js';


describe('资源硬零必须即时阻断派单', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetSlotBuffer();
    execSync.mockReturnValue('');
    pool.query.mockResolvedValue({ rows: [{ count: '0' }] });
    checkServerResources.mockReturnValue({ effectiveSlots: 12, metrics: { max_pressure: 0.1 } });
    getRemoteCapacity.mockReturnValue(null);
  });

  it('按机器容量和现役Codex节点计算可派发额度', async () => {
    getRemoteCapacity.mockReturnValue({ online: true, effectiveSlots: 2 });
    const budget = await calculateSlotBudget();
    expect(budget.dispatchAllowed).toBe(true);
    expect(budget.codex.available).toBe(true);
  });

  it('主 Worker 未知时没有默认容量', async () => {
    const budget = await calculateSlotBudget();
    expect(budget.codex).toMatchObject({ max: 0, available: false });
  });

  it.each([
    [false, 4, 0], ['false', 4, 0], [true, -1, 0], [true, 1.5, 0],
    [true, '3', 0], [true, 2, 2], [true, 8, 5],
  ])('西安在线时主 Worker 在线值 %j、容量 %j 仅提供 %i 个槽', (online, effectiveSlots, max) => {
    getRemoteCapacity.mockImplementation(id => id === 'us-mac-m4'
      ? { online, effectiveSlots } : { online: true, effectiveSlots: 4 });
    expect(getCodexMaxConcurrent()).toBe(max);
  });

  it('远端容量骤降零立即停派，恢复仍逐步增长', async () => {
    vi.stubEnv('CECELIA_LOCAL_EXECUTION_ENABLED', 'false');
    try {
      getTotalEffectiveSlots.mockReturnValue(12);
      expect((await calculateSlotBudget()).taskPool.available).toBe(12);
      getTotalEffectiveSlots.mockReturnValue(0);
      const stopped = await calculateSlotBudget();
      expect(stopped.taskPool.available).toBe(0);
      expect(stopped.dispatchAllowed).toBe(false);
      expect(stopped.resourceAdmissionBlocked).toBe(true);
      getTotalEffectiveSlots.mockReturnValue(12);
      expect((await calculateSlotBudget()).taskPool.available).toBe(1);
    } finally { vi.unstubAllEnvs(); }
  });
});
