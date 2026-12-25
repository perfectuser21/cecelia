import { describe, it, expect } from 'vitest';

// task-router.js 的 LOCATION_MAP 和 isValidTaskType
// 通过直接引用模块测试

describe('task-router codex_qa', () => {
  it.each(['codex_qa','codex_test_gen'])('旧入口 %s 无可用编程目标', async task_type => {
    const mod = await import('../task-router.js');
    expect(mod.getTaskLocation(task_type)).toBeNull();
    expect(mod.getTaskLocation({ task_type, location: 'xian' })).toBeNull();
  });

  it('存量位置不能覆盖编程入口，非编程任务保留位置', async () => {
    const { getTaskLocation } = await import('../task-router.js');
    expect(getTaskLocation({ task_type: 'codex_dev', location: 'xian' })).toBe('us');
    expect(getTaskLocation({ task_type: 'pr_review', location: 'xian', payload: { work_kind: 'coding_review' } })).toBe('us');
    expect(getTaskLocation({ task_type: 'pr_review', payload: { work_kind: 'operations' } })).toBe('xian');
    expect(getTaskLocation({ task_type: 'research', location: 'xian', payload: { work_kind: 'coding_mutation' } })).toBeNull();
    expect(getTaskLocation({ task_type: 'research', location: 'xian_m1' })).toBe('xian_m1');
  });

  it('D2: isValidTaskType 接受 codex_qa', async () => {
    const mod = await import('../task-router.js');
    expect(mod.isValidTaskType('codex_qa')).toBe(true);
  });

  it('D2: isValidTaskType 仍然接受已有类型', async () => {
    const mod = await import('../task-router.js');
    expect(mod.isValidTaskType('dev')).toBe(true);
    expect(mod.isValidTaskType('qa')).toBe(true);
    expect(mod.isValidTaskType('review')).toBe(true);
  });

  it('D2: isValidTaskType 拒绝未知类型', async () => {
    const mod = await import('../task-router.js');
    expect(mod.isValidTaskType('unknown_type')).toBe(false);
  });
});
