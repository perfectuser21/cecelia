import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { readAuth, fetchUsage, forbidden } = vi.hoisted(() => ({
  readAuth: vi.fn(), fetchUsage: vi.fn(),
  forbidden: vi.fn(() => { throw new Error('未授权的外部副作用'); }),
}));
// 只替换 I/O 边界；不复制账号排序算法，不读取机器上的凭据。
vi.mock('os', async original => ({ ...await original(), default: { ...(await original()).default, homedir: () => '/isolated-account-fixture' } }));
vi.mock('fs', async original => ({ ...await original(), readFileSync: (...args) => readAuth(...args) }));
vi.mock('child_process', async original => ({ ...await original(), spawn: forbidden, exec: forbidden, execSync: forbidden }));
vi.mock('../db.js', () => ({ default: { query: forbidden } }));
import { pickLocalAccountByDeficit } from '../executor.js';

const authFor = id => ({ tokens: { access_token: `fixture-${id}`, account_id: `fixture-account-${id}` } });
const usage = (fiveHourPct, sevenDayPct = 0, resetAfter = 302400) => ({
  rate_limit: { primary_window: { used_percent: fiveHourPct }, secondary_window: { used_percent: sevenDayPct, reset_after_seconds: resetAfter } },
});
function respondByAccount(data) {
  fetchUsage.mockImplementation(async (url, options) => {
    expect(url).toBe('https://chatgpt.com/backend-api/wham/usage');
    const id = options.headers['ChatGPT-Account-Id'].replace('fixture-account-', '');
    expect(options.headers.Authorization).toBe(`Bearer fixture-${id}`);
    expect(options.signal).toBeInstanceOf(AbortSignal);
    if (!data[id]) return { ok: false };
    return { ok: true, json: async () => data[id] };
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  readAuth.mockImplementation((file, encoding) => {
    expect(encoding).toBe('utf8');
    const match = /^\/isolated-account-fixture\/\.codex-(team[1-5])\/auth\.json$/.exec(file);
    if (!match) throw new Error('未配置的文件读取');
    return JSON.stringify(authFor(match[1]));
  });
  fetchUsage.mockReset().mockRejectedValue(new Error('未配置的 HTTP 请求'));
  vi.stubGlobal('fetch', fetchUsage);
});
afterEach(() => {
  expect(forbidden).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe('pickLocalAccountByDeficit 真实账号选择器', () => {
  it('旧桥只探测原有授权和现役名单的交集，不转发 team6', async () => {
    respondByAccount({ team1: usage(80), team2: usage(10), team6: usage(1) });
    expect(await pickLocalAccountByDeficit(3)).toEqual([{ id: 'team1', auth: authFor('team1') }]);
    expect(readAuth).toHaveBeenCalledTimes(1);
    expect(fetchUsage).toHaveBeenCalledTimes(1);
  });
  it('HTTP 失败不回退到停用账号', async () => {
    expect(await pickLocalAccountByDeficit()).toEqual([]);
    expect(fetchUsage).toHaveBeenCalledTimes(1);
  });
  it('maxAccounts 限制返回数量', async () => {
    respondByAccount({ team1: usage(10) });
    expect(await pickLocalAccountByDeficit(0)).toEqual([]);
  });
  it.each(['{}', 'invalid'])('缺少 token 或认证文件损坏的账号不请求用量', async raw => {
    readAuth.mockReturnValue(raw);
    expect(await pickLocalAccountByDeficit()).toEqual([]);
    expect(fetchUsage).not.toHaveBeenCalled();
  });
  it.each([[96, 0], [5, 100]])('拒绝超过上限的用量 %i, %i', async (five, seven) => {
    respondByAccount({ team1: usage(five, seven) });
    expect(await pickLocalAccountByDeficit()).toEqual([]);
  });
});
