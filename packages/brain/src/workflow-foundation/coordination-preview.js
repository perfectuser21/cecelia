// 内部接入试算。只接受平台可信快照。与生产共用组织、岗位、目标及交接规则，不提交实际任务。
import { digest } from '../orchestrator/commander-decision.js'
import { advance, assignment, organization, validateGoal } from './coordination.js'
import { requireFoundation as check } from './foundation-validation.js'

export function preview(registry, saved = []) {
  const config = structuredClone(registry)
  const rows = new Map()
  const key = (tenant, id) => JSON.stringify([tenant, id])
  function open(tenant, input) {
    const org = organization(config, tenant)
    const goal = validateGoal(org, structuredClone(input))
    const k = key(tenant, goal.request_id)
    const stamp = digest([org, goal])
    const prev = rows.get(k)
    if (prev) {
      check(prev.stamp === stamp, 'coordination_request_conflict')
      return
    }
    rows.set(k, {
      ...goal,
      tenant_id: tenant,
      stamp,
      phase: 'manager',
      paused: false,
      history: [],
      revisions: 0,
    })
  }
  function get(tenant, id) {
    const row = rows.get(key(tenant, id))
    check(row, 'coordination_not_found', 404)
    return row
  }
  for (const row of structuredClone(saved)) {
    const { tenant_id, request_id, department, goal, due_at } = row
    open(tenant_id, { request_id, department, goal, due_at })
    const target = get(tenant_id, request_id)
    check(row.stamp === target.stamp, 'organization_changed')
    Object.assign(target, row)
  }
  function counts() {
    const totals = new Map()
    for (const { tenant_id, phase, paused } of rows.values()) {
      const id = JSON.stringify([tenant_id, phase, paused])
      const item = totals.get(id) ?? { tenant_id, phase, paused, count: 0 }
      item.count++
      totals.set(id, item)
    }
    return [...totals.values()]
  }
  let running = false
  async function run(respond, { now, steps = 10 } = {}) {
    check(
      !running &&
        Number.isSafeInteger(steps) &&
        steps > 0 &&
        steps <= 10 &&
        (now === undefined || Number.isFinite(now)),
      'coordination_preview_invalid',
    )
    running = true
    try {
      for (let i = 0; i < steps; i++) {
        for (const row of rows.values()) {
          if (row.paused || ['done', 'escalated'].includes(row.phase)) continue
          const org = organization(config, row.tenant_id)
          if (Date.parse(row.due_at) <= (now ?? Date.now())) {
            Object.assign(row, { phase: 'escalated', reason: 'deadline' })
            continue
          }
          const role = assignment(org, row)
          const reply = structuredClone(await respond(structuredClone({ ...row, role })))
          const next = advance(org, row, reply)
          row.history.push({ phase: row.phase, reply })
          Object.assign(row, next)
        }
      }
    } finally {
      running = false
    }
  }
  return {
    open,
    run,
    counts,
    read: (tenant, id) => structuredClone(get(tenant, id)),
    pause(tenant, id, value) {
      check(typeof value === 'boolean', 'coordination_request_invalid')
      get(tenant, id).paused = value
    },
    snapshot: () => structuredClone([...rows.values()]),
  }
}
