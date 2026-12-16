// 内部接入试算。只接受平台可信快照。与生产共用组织、岗位、目标及交接规则，不提交实际任务。
import { digest } from '../orchestrator/commander-decision.js'
import { randomUUID } from 'node:crypto'
import { begin, turn } from './coordination-engine.js'
import { organization } from './coordination.js'
import { requireFoundation as check } from './foundation-validation.js'

export function preview(registry, saved = []) {
  let running = false
  const config = structuredClone(registry)
  const rows = new Map()
  const key = (tenant, id) => JSON.stringify([tenant, id])
  function open(tenant, input) {
    check(!running, 'coordination_preview_running')
    const org = organization(config, tenant)
    const goal = begin(org, structuredClone(input))
    const k = key(tenant, goal.request_id)
    const stamp = digest([org, goal])
    const prev = rows.get(k)
    if (prev) {
      check(prev.stamp === stamp, 'coordination_request_conflict')
      return
    }
    rows.set(k, { ...goal, stamp })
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
        for (const [k, row] of rows) {
          const org = organization(config, row.tenant_id)
          const clock = () => now ?? Date.now()
          let input
          const assigned = await turn(org, row, {
            now: clock(),
            dispatch: async (request, scope) => {
              const { workflow_id, release_id } = request
              input = {
                ...(row.phase === 'work' && row.history.some(e => e.plan_digest)
                  ? { phase: row.phase, workflow: row.workflow, input: request.input }
                  : request.input.coordination),
                tenant_id: scope.tenant_id,
                role: { workflow_id, release_id },
              }
              return {
                id: randomUUID(),
                tenant_id: scope.tenant_id,
                payload: { coordination_id: scope.request_id },
              }
            },
          })
          if (!input) {
            rows.set(k, assigned)
            continue
          }
          const reply = structuredClone(await respond(input))
          rows.set(
            k,
            await turn(org, assigned, {
              now: clock(),
              collect: async () => ({ reply, run_id: randomUUID() }),
            }),
          )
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
      check(!running, 'coordination_preview_running')
      const row = get(tenant, id)
      check(!['done', 'escalated'].includes(row.phase), 'coordination_version_conflict')
      row.paused = value
      row.version++
    },
    snapshot: () => structuredClone([...rows.values()]),
  }
}
