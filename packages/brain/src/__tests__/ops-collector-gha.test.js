import { execFileSync, execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { GHA_CRON_CMD, parseGhaCron, runOpsCollector, __resetOpsCollectorForTest } from '../ops-collector.js';
import { commandValue, fakePool, NOW } from './fixtures/ops-collector-command-values.mjs';

const source = JSON.stringify({
  cecelia: {
    'ci.yml': 'on:\n  schedule:\n    - cron: 0 3 * * 1\n    - cron: "*/30 * * * *"\n    - cron: "0 3 * * 1"',
    'nightly.yaml': 'on: {schedule: [{cron: "0 19 * * *"}]}',
    'manual.yml': 'on: push\njobs: {example: {name: "cron: 0 0 * * *"}}',
  },
  zenithjoy: { 'other.yml': "on: {schedule: [{cron: '0 3 * * 1'}]}" },
});

it('只采集主线提交的 schedule，保留跨仓同规则和同文件不同规则', () => {
  const home = mkdtempSync(join(tmpdir(), 'ops-gha-'));
  try {
    const cwd = join(home, 'perfect21/cecelia-scan-main');
    for (const [repo, files] of Object.entries(JSON.parse(source))) {
      const dir = join(repo === 'cecelia' ? cwd : join(home, 'perfect21/zenithjoy-workspace'), '.github/workflows');
      mkdirSync(dir, { recursive: true });
      for (const [file, data] of Object.entries(files)) writeFileSync(join(dir, file), data);
    }
    const git = (...args) => execFileSync('git', args, { cwd, env: { PATH: process.env.PATH, HOME: home } });
    git('init', '-q', '-b', 'cp-fixture');
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '-qm', 'test: schedule');
    git('branch', 'main');
    writeFileSync(join(cwd, '.github/workflows/ci.yml'), 'on: push');
    const out = execSync(GHA_CRON_CMD, { env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8' });
    const rows = parseGhaCron(out);
    expect(rows.map(r => r.schedule_desc).sort()).toEqual([
      'cron(UTC): */30 * * * *', 'cron(UTC): 0 19 * * *', 'cron(UTC): 0 3 * * 1', 'cron(UTC): 0 3 * * 1',
    ]);
    expect(new Set(rows.map(r => r.label)).size).toBe(4);
    expect(rows.map(r => r.label)).toContain('zenithjoy/other.yml');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it.each(['', '{', '{"cecelia":{},"zenithjoy":{"a.yml":"on: {schedule: [{cron: x}]}"}}',
  ...['null', '[]', '[{cron: "a b c d e"}]'].map(schedule => JSON.stringify({
    ...JSON.parse(source), zenithjoy: { 'invalid.yml': `on: {schedule: ${schedule}}` },
  })),
  JSON.stringify({ ...JSON.parse(source), zenithjoy: { 'broken.yml': 'on: [' } }),
])('采集不完整时报告失败，保留已知排程 %#', async out => {
  __resetOpsCollectorForTest();
  const pool = fakePool();
  const { results } = await runOpsCollector(pool, {
    now: NOW, inContainer: false, exec: cmd => cmd === GHA_CRON_CMD ? out : commandValue(cmd),
  });
  expect(results.gha.ok).toBe(false);
  expect(pool.queries.filter(q => q.params[0] === 'gha' && q.sql.includes('ops_schedule_entries'))).toEqual([]);
});
