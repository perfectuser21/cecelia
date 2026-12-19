import { describe, it, expect } from 'vitest';
import { runOutreachHealth } from '../outreach-health.js';
let now = 9000000000000;
const options = (extra = {}) => ({
  io: Object.fromEntries(['read','write','append','listDirs','exec'].map(k => [k, () => { throw Error('local forbidden'); }])),
  nowMs: now += 600000, inContainer: false,
  ...extra,
});
describe('触达线远端观察', () => {
  it('remote路径不执行本地控制与文件IO，触达日志通过Mac读取', async () => {
    const touches = []; let command;
    const io = Object.fromEntries(['read','write','append','listDirs','exec'].map(k => [k, () => {
      touches.push(k); throw Error('local forbidden');
    }]));
    const out = await runOutreachHealth(null, options({ io, remoteExecFn: async cmd => {
      command = cmd; return '[now] 无待触达单';
    } }));
    expect(touches).toEqual([]);
    expect(out.local).toEqual({ status: 'retired', reason: 'gateway_moved_to_macstudio' });
    expect(out.outreach.verdict).toBe('idle');
    expect(command).toContain('ssh -o BatchMode=yes -o ConnectTimeout=20 mmv');
    expect(command).toContain('jinnuoshengyuan@100.86.57.69');
    expect(command).toContain('tail -12 ~/outreach.log');
    expect(command).not.toContain('/opt/openclaw');
  });
  it('空转仍按原规则告警一次，远端失败/空日志为unknown且不泄密', async () => {
    const raised = [];
    const stalled = await runOutreachHealth(null, options({
      remoteExecFn: async () => Array(3).fill('[now] 话术缺失: NO_SCRIPT B').join('\n'),
      raiseFn: async (...args) => raised.push(args),
    }));
    expect(stalled.outreach.verdict).toBe('stalled');
    expect(raised).toHaveLength(1);
    expect(raised[0][1]).toBe('outreach_stalled');
    const bad = await runOutreachHealth(null, options({ remoteExecFn: async () => { throw Error('secret'); } }));
    expect(bad.outreach).toEqual({ verdict: 'unknown', error: 'outreach_evidence_unavailable' });
    expect(await runOutreachHealth(null, options({ remoteExecFn: async () => '' })))
      .toMatchObject({ outreach: { verdict: 'unknown' } });
  });
  it('5分钟内重复调用不再执行远端观察', async () => {
    let calls = 0; const time = now += 600000;
    const remoteExecFn = async () => { calls++; return '[now] 无待触达单'; };
    await runOutreachHealth(null, options({ nowMs: time, remoteExecFn }));
    expect(await runOutreachHealth(null, options({ nowMs: time + 299999, remoteExecFn }))).toEqual({ skipped: true });
    expect(calls).toBe(1);
    await runOutreachHealth(null, options({ nowMs: time + 300000, remoteExecFn }));
    expect(calls).toBe(2);
  });
});
