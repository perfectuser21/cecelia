import { expect, it } from 'vitest';
import { buildRemoteProgram } from '../skill-inventory-remote.js';
import { buildRecords } from '../skill-inventory-reconcile.js';

it('下发的盘点程序不访问退役配置，不再调用旧技能命令', () => {
  expect(buildRemoteProgram()).not.toMatch(/openclaw|clawdbot/i);
});

it('三个在用来源齐全且跑场机新鲜时，不再依赖旧来源才能核对', () => {
  const sources = Object.fromEntries(['repo', 'agents', 'claude'].map(k =>
    [k, { status: 'ok', items: [], broken: [] }]));
  const driftState = { truth: { status: 'ok' }, checked_at: new Date().toISOString() };
  const report = buildRecords({ sources }, { driftState });
  expect(report.sourcesOk).toBe(true);
  expect(report.counts).toEqual({ repo: 0, agents: 0, claude: 0 });
});
