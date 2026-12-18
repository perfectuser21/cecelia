import { digest } from '../orchestrator/commander-decision.js'
import { managerFields, managerPlan } from './enterprise-intake.js'
import { assignment } from './coordination.js'
import { requireFoundation as check } from './foundation-validation.js'

export function headOptions(org, department) {
  const entries = []
  let managed = false
  for (const [alias, role] of Object.entries(org.departments[department].workflows)) {
    try {
      const fields = managerFields(org.tenant_id, role)
      if (fields) managed = true
      entries.push([alias, fields])
    } catch {
      managed = true
    }
  }
  check(entries.length, 'coordination_no_available_workflows')
  return {
    available_workflows: entries.map(([alias]) => alias),
    ...(managed ? { workflow_fields: Object.fromEntries(entries) } : {}),
  }
}

// 每次返工重新确定本轮计划。部门负责人只能填写参数，不能指定企业、发布版本或审批模式。
export function workPlan(org, row, reply) {
  const head = reply ?? row.history.findLast((e) => e.phase === 'head' && e.reply?.action === 'assign')?.reply
  const role = assignment(org, row)
  const { tenant_id, request_id, revisions, org_digest } = row
  const overrides = head?.input
  check(
    overrides === undefined || (overrides && Object.getPrototypeOf(overrides) === Object.prototype),
    'coordination_input_invalid',
  )
  const plan = managerPlan(tenant_id, role, overrides ?? {})
  if (!plan) {
    check(
      overrides === undefined && !row.history.some((e) => e.plan_digest),
      'coordination_input_unconfigured',
    )
    return null
  }
  const plan_digest = digest({
    tenant_id,
    request_id,
    revisions,
    org_digest,
    goal: row.goal,
    department: row.department,
    workflow: row.workflow,
    role,
    plan,
    fields: managerFields(tenant_id, role),
    overrides: overrides ?? {},
  })
  return { ...plan, plan_digest }
}

export function currentPlan(org, row) {
  const plan = workPlan(org, row)
  const saved = row.history.findLast((e) => ['assign', 'revise'].includes(e.reply?.action))
  check(saved?.plan_digest === plan?.plan_digest, 'coordination_plan_changed')
  return plan
}

export function confirmation(org, row, { version, plan_digest }) {
  check(!row.paused && row.phase === 'work' && row.org_digest === digest(org), 'coordination_not_confirmable')
  const plan = currentPlan(org, row)
  check(plan?.mode === 'confirm' && plan.plan_digest === plan_digest, 'coordination_plan_changed')
  const last = row.history.at(-1)
  if (
    last?.action === 'confirmed' &&
    last.version === version &&
    row.version === version + 1 &&
    last.plan_digest === plan_digest
  )
    return null
  check(
    row.version === version &&
      !row.task_id &&
      row.reason === 'awaiting_confirmation' &&
      last?.plan_digest === plan_digest &&
      digest(last.input) === digest(plan.input),
    'coordination_version_conflict',
  )
  return { phase: 'work', action: 'confirmed', at: new Date().toISOString(), version, plan_digest }
}
