import { expect } from 'vitest';

export function checkOwnerGroups(body, text, commerce, operations, unknown) {
  expect(body.owner_groups).toHaveLength(3);
  const groups = new Map(body.owner_groups.map(group => [group.agent_id, group]));
  const sales = groups.get('recurring.commerce.head');
  expect(sales.owner.agent).toBe('电商主管');
  expect(sales.plan_ids.slice().sort()).toEqual([...commerce].sort());
  expect(sales.gaps).toEqual([]);
  const ops = groups.get('recurring.operations.head');
  expect(ops.owner.agent).toBe('经营主管');
  expect(ops.plan_ids.slice().sort()).toEqual([...operations].sort());
  expect(ops.gaps).toEqual([{ reason: expect.stringContaining('登记'), plan_ids: ops.plan_ids }]);
  expect(groups.get(null)).toMatchObject({ owner: null, plan_ids: [unknown] });
  expect(body.workflow_dispatches.every(task => task.role === 'cmo')).toBe(true);
  expect(text.split('id="workflows"')[1].match(/待认领/g)).toHaveLength(1);
  expect(text).toContain('test_recurring_shared（77 条派单）');
  expect(text).toContain('（2 条计划）');
  expect(text).toContain('cmo');
}

export function checkLatestDispatch(plans, text) {
  expect(plans[1].latest_dispatch).toBeNull();
  expect(plans[0].latest_dispatch).toMatchObject({
    task_id: plans[0].runs[1].id, role: 'cmo', at: '2026-01-01T00:02:00.000Z',
    queue_ms: 65000, execution_ms: null,
  });
  expect(text).toContain('最近派发');
}
