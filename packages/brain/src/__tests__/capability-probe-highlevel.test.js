import { describe, it, expect, vi } from 'vitest';

vi.mock('../db.js', () => ({ default: { query: vi.fn() } }));

describe('capability-probe high-level probes', () => {
  it('保留进化扫描，停止检测已退役的定时记忆产出', async () => {
    const { PROBES } = await import('../capability-probe.js');
    const names = PROBES.map(p => p.name);
    expect(names).not.toContain('rumination');
    expect(names).toContain('evolution');
    expect(names).not.toContain('consolidation');
    expect(names).not.toContain('self_drive_health');
  });
});
