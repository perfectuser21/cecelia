import { describe, expect, it } from 'vitest';
import { preFlightCheck } from '../pre-flight-check.js';

const task = { task_type: 'codex_dev', title: '修', priority: 'P1' };
const dbPool = { query: async () => ({ rows: [] }) };

describe('codex_dev 派发前检查', () => {
  it.each(['改', 'test', 'fix', 'update', '清理 TODO、FIXME、TBD 和 xxx 标记'])(
    '接受非空需求 %s', async description => {
      const result = await preFlightCheck({ ...task, description }, { dbPool });
      expect(result).toEqual({ passed: true, issues: [], suggestions: [] });
    },
  );

  it.each([
    { prd_content: '改名' },
    { payload: { thin_prd: '改名' } },
    { payload: { prd_summary: '改名' } },
    { description: '  ', prd_content: '改名' },
  ])('接受已有需求来源 %j', async source => {
    expect((await preFlightCheck({ ...task, ...source }, { dbPool })).passed).toBe(true);
  });

  it.each([
    [{ title: '  ' }, 'Task title is empty'],
    [{ description: undefined }, 'Task description is empty'],
    [{ description: '  ', payload: { thin_prd: ' ' } }, 'Task description is empty'],
    [{ priority: 'P5' }, 'Invalid priority: P5'],
    [{ skill: '/unknown' }, 'Unknown skill: /unknown'],
  ])('仍拒绝无效字段 %j', async (fields, issue) => {
    const result = await preFlightCheck({ ...task, description: '改名', ...fields }, { dbPool });
    expect(result.passed).toBe(false);
    expect(result.issues).toEqual([issue]);
    expect(result.suggestions.join(' ')).not.toMatch(/PRD/i);
  });

  it('仍执行动态禁止规则', async () => {
    const rule = {
      rule: 'deny_keyword', field: 'description', patterns: ['TODO'],
      reason: '禁止此操作', severity: 'block',
    };
    const pool = { query: async () => ({ rows: [{ id: '1', title: '限制', dispatch_constraint: rule }] }) };
    const result = await preFlightCheck({ ...task, description: '清理 TODO' }, { dbPool: pool });
    expect(result.passed).toBe(false);
    expect(result.issues.join(' ')).toContain(rule.reason);
  });

  it('dev 仍执行长度和占位词检查', async () => {
    const result = await preFlightCheck({ ...task, task_type: 'dev', description: 'TODO' }, { dbPool });
    expect(result.passed).toBe(false);
    expect(result.issues).toEqual([
      'Task title too short (< 5 characters)',
      'Task description too short (< 20 characters)',
      'Description contains placeholder text',
    ]);
  });
});
