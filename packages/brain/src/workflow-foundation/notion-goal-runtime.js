import { tenantBoard } from './coordination-board.js'
import { assignment, organization } from './coordination.js'
import { registryFromEnvironment } from './coordination-runtime.js'
import { onlyKeys, requireFoundation as check, UUID } from './foundation-validation.js'
import { goalClient } from './notion-goal-client.js'
import { departmentRoutes, syncGoals } from './notion-goals.js'

function bindings(pool) {
  let sources
  try {
    sources = JSON.parse(process.env.CECELIA_NOTION_GOAL_SOURCES || '[]')
  } catch {
    throw new Error('notion_goal_config_invalid')
  }
  check(Array.isArray(sources), 'notion_goal_config_invalid')
  const seen = new Set()
  return sources.map((source) => {
    onlyKeys(source, ['tenant_id', 'department', 'data_source_id', 'department_label', 'departments', 'mode'])
    const { tenant_id, data_source_id, mode } = source
    const id = String(data_source_id).toLowerCase()
    check(
      ['preview', 'live'].includes(mode) &&
        typeof data_source_id === 'string' &&
        UUID.test(id) &&
        !seen.has(id) &&
        typeof tenant_id === 'string' && tenant_id.trim(),
      'notion_goal_binding_invalid',
    )
    const routes = departmentRoutes(source)
    seen.add(id)
    if (mode === 'preview') return { source, board: null }
    const registry = registryFromEnvironment()
    const org = organization(registry, tenant_id)
    for (const { department } of routes.values()) assignment(org, { department, phase: 'manager' })
    return { source, board: tenantBoard(pool, registry, tenant_id) }
  })
}

let active = false
export async function tickDailyGoals(pool) {
  if (active) return { ok: false, error: 'notion_goal_sync_busy' }
  active = true
  try {
    const sources = bindings(pool)
    const totals = { sources: sources.length, pages: 0, written: 0, invalid: 0, errors: 0 }
    for (const { source, board } of sources) {
      try {
        const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date())
        const client = goalClient(source, process.env.NOTION_API_KEY)
        const counts = await syncGoals({ source, board, day, client })
        for (const key of ['pages', 'written', 'invalid', 'errors']) totals[key] += counts[key]
      } catch {
        totals.errors++
      }
    }
    return totals.errors
      ? { ...totals, ok: false, error: 'notion_goal_sync_failed' }
      : { ...totals, ok: true }
  } finally {
    active = false
  }
}
