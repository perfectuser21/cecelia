import { describe, it, expect } from 'vitest';
import { CODEX_ACCOUNTS } from '../../../packages/brain/src/llm-capacity.js';
import { CODEX_TEAM_HOMES } from '../../../packages/brain/src/llm-caller.js';

describe('G5 step1 · Codex 账号池与容量登记表一致性', () => {
  it('容量只登记 team1 和 team6', () => {
    expect(CODEX_ACCOUNTS.map(a => a.name)).toEqual(['team1', 'team6']);
    expect(CODEX_ACCOUNTS.every(a => a.vendor === 'codex')).toBe(true);
  });

  it('调用池完整覆盖现役账号且不含额外目录', () => {
    expect(CODEX_TEAM_HOMES).toEqual(CODEX_ACCOUNTS.map(a => a.home));
  });
});
