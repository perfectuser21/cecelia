import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../db.js', () => { throw new Error('no_db'); });
vi.mock('fs', () => ({
  existsSync: vi.fn(() => false),
  readFileSync: vi.fn(() => { throw new Error('ENOENT'); }),
}));
vi.mock('../account-usage.js', () => ({
  getAccountUsage: vi.fn().mockResolvedValue({}),
}));

describe('llm-capacity codex 池', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('codex 账本 仅两个现役账号', async () => {
    const { getLlmCapacitySnapshot } = await import('../llm-capacity.js');
    const snapshot = await getLlmCapacitySnapshot({ force: true });
    const codex = (snapshot.snapshot ?? snapshot).vendors.codex;
    expect(codex.total_count).toBe(2);
    const names = codex.accounts.map((a) => a.name).sort();
    expect(names).toEqual(['team1', 'team6']);
  });

  it('装载器故障时保留现役池并全部标为未知', async () => {
    const { getLlmCapacitySnapshot, clearLlmCapacityCache } = await import('../llm-capacity.js');
    clearLlmCapacityCache();
    const snapshot = await getLlmCapacitySnapshot({ forceRefresh: true });
    const codex = (snapshot.snapshot ?? snapshot).vendors.codex;
    expect(codex).toMatchObject({ available_count: 0, unknown_count: 2 });
    expect(codex.poller, '降级没留痕').toBe('error');
  });
});
