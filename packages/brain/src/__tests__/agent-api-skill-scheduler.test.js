import { describe, expect, it, vi } from 'vitest';
import { createAgentApiSkillScheduler } from '../agent-api-skill-scheduler.js';

const config = { enabled: true, apiKey: 'fixture', bundleRoot: '/fixture' };
const claim = { id: 'task', tenant_id: 'tenant', claimed_by: 'worker', claim_epoch: 'epoch' };

describe('Agent API Skill 调度', () => {
  it('配置未启用或不完整时不认领', async () => {
    const take = vi.fn();
    for (const settings of [{ ...config, enabled: false }, { ...config, apiKey: '' }, { ...config, bundleRoot: '' }]) {
      const job = createAgentApiSkillScheduler({ readConfig: () => settings, claim: take });
      await job({});
    }
    expect(take).not.toHaveBeenCalled();
  });
  it('配置不完整时仍恢复已有待交付记录', async () => {
    const sweep = vi.fn().mockResolvedValue(0);
    const take = vi.fn();
    const job = createAgentApiSkillScheduler({ readConfig: () => ({ enabled: false }), claim: take, sweep });
    const pool = { query: vi.fn() };
    await job(pool);
    await new Promise(resolve => setImmediate(resolve));
    expect(sweep).toHaveBeenCalledWith(pool);
    expect(take).not.toHaveBeenCalled();
  });
  it('后台执行不阻塞调度且单进程不会重复领取', async () => {
    let finish;
    const run = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    const take = vi.fn().mockResolvedValue(claim);
    const job = createAgentApiSkillScheduler({ readConfig: () => config, claim: take, run });
    await job({}); await job({});
    expect(take).toHaveBeenCalledTimes(1);
    await new Promise(resolve => setImmediate(resolve));
    expect(run).toHaveBeenCalledTimes(1);
    finish({ state: 'success' });
    await new Promise(resolve => setImmediate(resolve));
    await job({});
    expect(take).toHaveBeenCalledTimes(2);
  });
  it('执行前置错误移交受控处置', async () => {
    const fail = vi.fn().mockResolvedValue();
    const pool = {};
    const job = createAgentApiSkillScheduler({ readConfig: () => config, claim: vi.fn().mockResolvedValue(claim),
      run: vi.fn().mockRejectedValue(Error('preflight')), fail });
    await job(pool);
    await new Promise(resolve => setImmediate(resolve));
    expect(fail).toHaveBeenCalledWith(pool, claim);
  });
});
