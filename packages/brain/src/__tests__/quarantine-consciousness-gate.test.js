import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

// ── mock 区（顺序与 quarantine-block.test.js 保持一致的写法）──────

const mockPool = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../db.js', () => ({ default: mockPool }));

const mockEmit = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('../event-bus.js', () => ({ emit: mockEmit }));

const mockUpsertLearning = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('../learning.js', () => ({ upsertLearning: mockUpsertLearning }));

const mockCallLLM = vi.hoisted(() => vi.fn().mockResolvedValue({ text: 'mock分析结果' }));
vi.mock('../llm-caller.js', () => ({ callLLM: mockCallLLM }));

const mockIsConsciousnessEnabled = vi.hoisted(() => vi.fn());
vi.mock('../consciousness-guard.js', () => ({
  isConsciousnessEnabled: mockIsConsciousnessEnabled,
}));

// ── 导入被测模块 ──────────────────────────────────────────
let quarantineTask, QUARANTINE_REASONS;

beforeAll(async () => {
  vi.resetModules();
  const mod = await import('../quarantine.js');
  quarantineTask = mod.quarantineTask;
  QUARANTINE_REASONS = mod.QUARANTINE_REASONS;
});

// ── 辅助函数 ────────────────────────────────────────────

function mockTaskRow(taskId, failureCount) {
  return {
    id: taskId,
    title: '测试任务',
    status: 'in_progress',
    task_type: 'dev',
    description: '测试描述',
    payload: { failure_count: failureCount },
  };
}

describe('隔离仅记录失败事实', () => {
  beforeEach(() => {
    mockPool.query.mockReset();
    mockEmit.mockClear();
    mockUpsertLearning.mockClear();
    mockCallLLM.mockClear();
    mockIsConsciousnessEnabled.mockReset();
  });

  it.each([true, false])('意识开关 %s 不影响隔离，也不触发模型分析', async enabled => {
    mockIsConsciousnessEnabled.mockReturnValue(enabled);

    const taskId = 'task-disabled-001';
    mockPool.query
      .mockResolvedValueOnce({ rows: [mockTaskRow(taskId, 3)] }) // SELECT task
      .mockResolvedValueOnce({ rows: [] }); // UPDATE tasks SET status='quarantined'

    const result = await quarantineTask(taskId, QUARANTINE_REASONS.REPEATED_FAILURE, {});

    expect(result.success).toBe(true);
    expect(mockEmit).toHaveBeenCalledWith('task_quarantined', 'quarantine', expect.objectContaining({ task_id: taskId }));
    expect(mockCallLLM).not.toHaveBeenCalled();
    expect(mockUpsertLearning).not.toHaveBeenCalled();
  });

});
