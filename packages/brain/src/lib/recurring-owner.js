const commerce = { agent_id: 'recurring.commerce.head', owner: Object.freeze({ dept: '电商部', agent: '电商主管' }) };
const operations = { agent_id: 'recurring.operations.head', owner: Object.freeze({ dept: '部门经营', agent: '经营主管' }) };

const owners = new Map([
  ['cecd1e6d-c214-46ed-895e-8a551d9ed4f8', commerce],
  ['73fa9228-48f8-4a6b-8997-42b0e7eeabd0', commerce],
  ['d7fbe362-1b47-4975-8e7c-cdd0a29f4396', commerce],
  ['7ca1170f-3a08-4207-bd97-636de9e4b36b', commerce],
  ['41f5542b-df35-4741-8646-1d0091d5e3ae', commerce],
  ['cfab0102-3a1b-4d12-ae82-4198dcb93baa', operations],
  ['aa9fa2a8-69f8-4ee6-9caa-1d6659221246', operations],
]);

export function recurringOwner(id) {
  return owners.get(id)?.owner ?? null;
}

export function ownerGroups(plans) {
  const groups = Map.groupBy(plans, plan => plan.ownership.agent_id);
  return Array.from(groups, ([agent_id, items]) => {
    const gaps = new Map();
    for (const plan of items) {
      for (const reason of plan.ownership.gaps) {
        if (!gaps.has(reason)) gaps.set(reason, []);
        gaps.get(reason).push(plan.id);
      }
    }
    return {
      agent_id, owner: items[0].owner, plan_ids: items.map(plan => plan.id),
      gaps: Array.from(gaps, ([reason, plan_ids]) => ({ reason, plan_ids })),
    };
  });
}

export async function readDepartments(db) {
  const { rows } = await db.query(`
    SELECT d.id, d.name, d.area_id, d.leader
    FROM org_units d
    WHERE d.unit_type = 'department' AND d.status = 'active'
      AND d.leader = ANY($1::text[])
      AND EXISTS (SELECT 1 FROM org_unit_members m WHERE m.org_unit_id = d.id
                  AND m.member_type = 'agent' AND m.member_ref = d.leader)`,
  [[commerce.agent_id, operations.agent_id]]);
  return Map.groupBy(rows, department => department.leader);
}

export function ownership(planId, departments, organization) {
  const agent_id = owners.get(planId)?.agent_id ?? null;
  const matches = departments.get(agent_id) ?? [];
  const department = matches.length === 1 ? matches[0] : null;
  const gaps = [];
  if (!agent_id) {
    gaps.push(planId ? '待认领，请按计划 ID 登记主管' : '待认领，请按派单 ID 登记主管');
  } else if (!department) {
    gaps.push(matches.length ? '主管关联多个在编部门，需确认唯一部门' : '缺少在编部门负责人和 Agent 成员的同一标识登记');
  } else if (!department.area_id) {
    gaps.push('部门未关联业务区域');
  }
  if (!organization?.effective_area) {
    gaps.push('缺少可核验的工作流或业务区域关联');
  } else if (department?.area_id && !organization.area_path.some(area => area.id === department.area_id)) {
    gaps.push('工作流归属路径不含主管部门的业务区域');
  }
  return {
    agent_id, decision: agent_id ? 'bb35d610' : null,
    department_id: department?.id ?? null, department_name: department?.name ?? null,
    area_id: department?.area_id ?? null, gaps,
  };
}
