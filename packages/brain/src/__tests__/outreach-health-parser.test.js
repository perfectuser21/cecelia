import { describe, it, expect } from 'vitest';
import { parseOutreachHealth } from '../outreach-health.js';

describe('触达线活性', () => {
  const tick = (t, msg) => `[${t}] ${msg}`;
  it('连续空转（无成功发送）判 stalled 并给出原因', () => {
    const log = [
      tick('0916-09:00:00', '话术缺失: NO_SCRIPT B'),
      tick('0916-09:30:00', '话术缺失: NO_SCRIPT B'),
      tick('0916-10:02:26', '话术缺失: NO_SCRIPT B'),
    ].join('\n');
    const h = parseOutreachHealth(log);
    expect(h.verdict).toBe('stalled');
    expect(h.reason).toMatch(/NO_SCRIPT/);
    expect(h.stalledTicks).toBe(3);
  });
  it('有成功发送则判 healthy（拟人跳过不算故障）', () => {
    const log = [
      tick('0916-09:00:00', '拟人跳过本tick'),
      tick('0916-09:30:00', '话术缺失: NO_SCRIPT B'),
      tick('0916-10:00:00', '单#12: 张三(dy123) via 主号 [profile]'),
    ].join('\n');
    expect(parseOutreachHealth(log).verdict).toBe('healthy');
  });
  it('全是拟人跳过/无待触达 → idle，不误报', () => {
    const log = [
      tick('0916-09:00:00', '拟人跳过本tick'),
      tick('0916-09:30:00', '无待触达单'),
    ].join('\n');
    expect(parseOutreachHealth(log).verdict).toBe('idle');
  });
  it('空日志不崩，判 unknown', () => {
    expect(parseOutreachHealth('').verdict).toBe('unknown');
  });
});
