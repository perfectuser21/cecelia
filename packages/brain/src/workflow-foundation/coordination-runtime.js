import { currentPlan } from './manager-intake.js'
import { digest } from '../orchestrator/commander-decision.js'
import { createFoundationTask } from './registry.js'
import { organization } from './coordination.js'
import { tickTenant } from './coordination-board.js'

export function registryFromEnvironment() {
  const list = JSON.parse(process.env.CECELIA_COORDINATION_ORGS || '[]')
  if (!Array.isArray(list)) throw Error('coordination_registry_invalid')
  if (list.length) organization(list, list[0].tenant_id)
  return list
}

export function dispatchRole(db, request, coordination) {
  return createFoundationTask(null, request, { transaction: db, coordination })
}

export async function tickOrganizations(pool) {
  const registry = registryFromEnvironment()
  const counts = {}
  for (const org of registry) {
    try {
      const phase = await tickTenant(pool, registry, org.tenant_id, dispatchRole)
      counts[phase] = (counts[phase] ?? 0) + 1
    } catch {
      counts.errors = (counts.errors ?? 0) + 1
      console.warn('[coordination] tenant_tick_failed', org.tenant_id)
    }
  }
  return counts
}

// Supplied only to the trusted foundation worker. Config removal fences queued work.
export async function eligibleCoordinationTasks(db, machine) {
  let registry
  try {
    registry = registryFromEnvironment()
  } catch {
    return []
  }
  const allowed = registry.filter((org) => org.machine_id === machine)
  if (!allowed.length) return []
  const { rows } = await db.query(
    `SELECT c.*,t.payload->'workflow_input' AS work_input FROM tenant_coordination c
    JOIN unnest($1::text[],$2::text[]) AS org(tenant_id,config)
      ON org.tenant_id=c.tenant_id AND org.config=c.org_digest
    JOIN tasks t ON t.id=c.task_id AND t.tenant_id=c.tenant_id
      AND t.payload->>'coordination_id'=c.request_id::text
    WHERE NOT c.paused AND c.due_at>clock_timestamp() AND c.task_id IS NOT NULL
      AND c.phase NOT IN ('done','escalated')`,
    [allowed.map((o) => o.tenant_id), allowed.map((o) => digest(o))],
  )
  const orgs = new Map(allowed.map((org) => [org.tenant_id, org]))
  return rows
    .filter((row) => {
      if (row.phase !== 'work') return true
      try {
        const plan = currentPlan(orgs.get(row.tenant_id), row)
        return !plan || digest(plan.input) === digest(row.work_input)
      } catch {
        return false
      }
    })
    .map((row) => row.task_id)
}
