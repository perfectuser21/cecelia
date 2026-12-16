import { onlyKeys, requireFoundation as check, UUID } from './foundation-validation.js'

const identifier = (s) => typeof s === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99}$/.test(s)
const text = (s, n) => typeof s === 'string' && s.trim().length > 0 && s.length <= n
function verifyRole(role) {
  onlyKeys(role, ['workflow_id', 'release_id'])
  check(
    [role.workflow_id, role.release_id].every((id) => typeof id === 'string' && UUID.test(id)),
    'coordination_role_invalid',
  )
}
function entries(map) {
  check(
    map &&
      Object.getPrototypeOf(map) === Object.prototype &&
      Object.keys(map).length > 0 &&
      Object.keys(map).every(identifier),
    'coordination_roles_invalid',
  )
  return Object.values(map)
}

// Only the operator registry supplies identities and release IDs. A goal can select a local alias.
export function organization(config, tenantId) {
  check(Array.isArray(config) && identifier(tenantId), 'coordination_config_invalid')
  const tenants = new Map()
  for (const org of config) {
    onlyKeys(org, ['tenant_id', 'machine_id', 'manager', 'departments'])
    check(
      identifier(org.tenant_id) && identifier(org.machine_id) && !tenants.has(org.tenant_id),
      'coordination_scope_invalid',
    )
    verifyRole(org.manager)
    for (const dept of entries(org.departments)) {
      onlyKeys(dept, ['head', 'workflows'])
      verifyRole(dept.head)
      entries(dept.workflows).forEach(verifyRole)
    }
    tenants.set(org.tenant_id, org)
  }
  check(tenants.has(tenantId), 'coordination_tenant_unknown', 404)
  return tenants.get(tenantId)
}

export function assignment(org, c) {
  check(
    identifier(c.department) && Object.hasOwn(org.departments, c.department),
    'coordination_department_unknown',
    404,
  )
  const dept = org.departments[c.department]
  if (['manager', 'report'].includes(c.phase)) return org.manager
  if (['head', 'review'].includes(c.phase)) return dept.head
  check(
    c.phase === 'work' && identifier(c.workflow) && Object.hasOwn(dept.workflows, c.workflow),
    'coordination_workflow_unknown',
  )
  return dept.workflows[c.workflow]
}

export function advance(org, c, reply) {
  const allowed = ['summary', 'action', 'workflow', 'evidence']
  if (c.phase === 'head' && reply?.action === 'assign') allowed.push('input')
  const escalate = (reason) => ({ ...c, phase: 'escalated', reason })
  if (
    !reply ||
    !text(reply.summary, 2000) ||
    !text(reply.action, 32) ||
    Object.keys(reply).some((k) => !allowed.includes(k))
  )
    return escalate('invalid_reply')
  const next = { ...c }
  if (reply.action === 'escalate') return escalate('decision_required')
  switch (c.phase + '/' + reply.action) {
    case 'manager/delegate':
      next.phase = 'head'
      break
    case 'head/assign':
      next.phase = 'work'
      next.workflow = reply.workflow
      try {
        assignment(org, next)
      } catch {
        return escalate('unknown_workflow')
      }
      break
    case 'work/deliver':
      if (
        !Array.isArray(reply.evidence) ||
        !reply.evidence.length ||
        reply.evidence.length > 24 ||
        !reply.evidence.every((ref) => text(ref, 500))
      )
        return escalate('missing_evidence')
      next.phase = 'review'
      break
    case 'review/revise':
      next.revisions = (c.revisions ?? 0) + 1
      if (next.revisions > 2) return escalate('revision_limit')
      next.phase = 'work'
      break
    case 'review/accept':
      next.phase = 'report'
      break
    case 'report/close':
      next.phase = 'done'
      break
    default:
      return escalate('no_progress')
  }
  return next
}

export function validateGoal(org, input) {
  onlyKeys(input, ['request_id', 'goal', 'department', 'due_at'])
  const { request_id, goal, department, due_at } = input
  check(
    typeof request_id === 'string' &&
      UUID.test(request_id) &&
      typeof goal === 'string' &&
      goal.trim() &&
      goal.length <= 4000 &&
      typeof due_at === 'string' &&
      Number.isFinite(Date.parse(due_at)) &&
      due_at.endsWith('Z'),
    'coordination_request_invalid',
    400,
  )
  assignment(org, { department, phase: 'manager' })
  return input
}
