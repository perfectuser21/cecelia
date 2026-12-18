import { beforeEach, expect, it } from 'vitest';
import { __resetOpsCollectorForTest, runOpsCollector } from '../ops-collector.js';
import { NOW, commandValue, fakePool } from './fixtures/ops-collector-command-values.mjs';

beforeEach(() => __resetOpsCollectorForTest());

it('退休后真实采集只运行现役来源，保留历史且不再写 OpenClaw 或 n8n 快照或心跳', async () => {
  const pool = fakePool();
  const commands = [];
  const result = await runOpsCollector(pool, {
    now: NOW, inContainer: false,
    exec: async command => { commands.push(command); return commandValue(command); },
  });
  expect(commands.filter(command => /openclaw|clawdbot/i.test(command))).toHaveLength(0);
  expect(pool.queries.some(({ sql, params }) =>
    /openclaw|ops_skills|ops_skill_versions/i.test(sql) || params?.includes('openclaw')
  )).toBe(false);
  expect(commands.filter(command => /n8n|execution_entity|execution_data/.test(command))).toEqual([]);
  expect(Object.keys(result.results).sort()).toEqual([
    'launchd', 'gha', 'crontab_mmv', 'crontab_usvps',
  ].sort());
  expect(Object.values(result.results).every(source => source.ok)).toBe(true);
  expect(pool.queries.filter(({ sql, params }) => /n8n|ops_runs|ops_workflows/.test(sql)
    || params?.some(value => value === 'n8n' || value === 'n8n-runs'))).toEqual([]);
  expect(pool.queries.some(({ sql }) => /DELETE|TRUNCATE/.test(sql))).toBe(false);
  expect(pool.queries.some(({ sql }) => sql.includes('INSERT INTO ops_agents'))).toBe(true);
  expect(pool.queries.some(({ sql }) => sql.includes('INSERT INTO ops_schedule_entries'))).toBe(true);
});

it('单源失败且该来源心跳写入失败时，其他现役来源仍完成，调度能收到写入错误', async () => {
  const pool = fakePool();
  const record = pool.query;
  pool.query = async (sql, params) => {
    if (sql.includes('ops_source_heartbeats') && params[0] === 'launchd') throw Error('launchd heartbeat failed');
    return record(sql, params);
  };
  const commands = [];
  await expect(runOpsCollector(pool, {
    now: NOW, inContainer: false,
    exec: async command => {
      commands.push(command);
      if (command === 'launchctl list') throw Error('fixture connection timed out');
      return commandValue(command);
    },
  })).rejects.toThrow('launchd heartbeat failed');
  expect(commands.some(c => /openclaw|clawdbot/i.test(c))).toBe(false);
  expect(pool.queries.filter(q => q.sql.includes('INSERT INTO ops_source_heartbeats'))
    .map(q => [q.params[0], q.params[1], q.params[3]])).toEqual([
    ['gha', 'github', 'ok'], ['crontab', 'mmv', 'ok'], ['crontab', 'us-vps', 'ok'],
  ]);
});
