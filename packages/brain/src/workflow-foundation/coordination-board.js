import { confirmation } from './manager-intake.js'
import { digest } from '../orchestrator/commander-decision.js'
import { onlyKeys, requireFoundation as check, UUID } from './foundation-validation.js'
import { begin, turn } from './coordination-engine.js'
import { organization } from './coordination.js'

const key = 'tenant_id=$1 AND request_id=$2'
const live = "phase NOT IN ('done','escalated')"
const idOk = (x) => typeof x === 'string' && UUID.test(x)

// Trusted caller binds the organization before exposing a board. No tenant selector in task input.
export function tenantBoard(pool, registry, tenantId) {
  const org = organization(structuredClone(registry), tenantId)
  const scope = digest(org)
  async function read(requestId) {
    check(idOk(requestId), 'coordination_request_invalid', 400)
    const {
      rows: [row],
    } = await pool.query('SELECT * FROM tenant_coordination WHERE ' + key, [tenantId, requestId])
    check(row, 'coordination_not_found', 404)
    return row
  }
  async function open(input) {
    const { request_id, goal, department, due_at } = begin(org, input)
    await pool.query(
      `INSERT INTO tenant_coordination(tenant_id,request_id,goal,department,due_at,org_digest,phase)
      VALUES($1,$2,$3,$4,$5,$6,'manager') ON CONFLICT DO NOTHING`,
      [tenantId, request_id, goal, department, due_at, scope],
    )
    const row = await read(request_id)
    check(
      row.goal === goal &&
        row.department === department &&
        row.org_digest === scope &&
        row.due_at.getTime() === Date.parse(due_at),
      'coordination_request_conflict',
    )
    return row
  }
  async function pause(requestId, version, paused) {
    check(
      typeof paused === 'boolean' && Number.isSafeInteger(version) && idOk(requestId),
      'coordination_request_invalid',
      400,
    )
    const {
      rows: [row],
    } = await pool.query(
      `UPDATE tenant_coordination SET paused=$3,version=version+1
      WHERE ${key} AND version=$4 AND ${live} RETURNING *`,
      [tenantId, requestId, paused, version],
    )
    check(row, 'coordination_version_conflict')
    return row
  }
  async function confirm(requestId, body) {
    onlyKeys(body, ['version', 'plan_digest'])
    check(
      Number.isSafeInteger(body.version) &&
        typeof body.plan_digest === 'string' &&
        /^[a-f0-9]{64}$/.test(body.plan_digest),
      'coordination_request_invalid',
      400,
    )
    const row = await read(requestId)
    const event = confirmation(org, row, body)
    if (!event) return row
    const result = await pool.query(
      `UPDATE tenant_coordination SET reason=NULL,version=version+1,
       history=history||jsonb_build_array($4::jsonb),checked_at=clock_timestamp()
       WHERE ${key} AND version=$3 AND NOT paused AND phase='work' AND task_id IS NULL
       AND reason='awaiting_confirmation' AND due_at>clock_timestamp() RETURNING *`,
      [tenantId, requestId, body.version, JSON.stringify(event)],
    )
    if (result.rows.length) return result.rows[0]
    const latest = await read(requestId)
    check(!confirmation(org, latest, body), 'coordination_version_conflict')
    return latest
  }
  return { open, read, pause, confirm }
}

export async function boardCounts(pool) {
  return (
    await pool.query(`SELECT tenant_id,phase,paused,count(*)::int AS count FROM tenant_coordination
    GROUP BY tenant_id,phase,paused ORDER BY tenant_id,phase,paused`)
  ).rows
}

function receipt(task, managedWork) {
  const result = task.result?.foundation_result?.workflow_result
  if (
    !result ||
    result.status !== 'completed' ||
    result.task_id !== task.id ||
    !idOk(result.run_id) ||
    result.run_id !== task.result?.foundation_runner?.run_id
  )
    return null
  if (!Array.isArray(result.deliveries) || !Array.isArray(result.evidence)) return null
  const outputs = result.deliveries.filter((d) => d?.outputs && Object.hasOwn(d.outputs, 'handoff'))
  // 普通 Workflow 交付本身即为复核依据，不要求业务 Skill 额外生成管理协议。
  if (managedWork && !outputs.length && result.deliveries.length)
    return { action: 'deliver', summary: result.summary, evidence: result.evidence.map((e) => e?.ref) }
  if (outputs.length !== 1) return null
  const reply = outputs[0].outputs.handoff
  if (!reply || typeof reply !== 'object' || Object.hasOwn(reply, 'evidence')) return null
  return { ...reply, evidence: result.evidence?.map((e) => e?.ref) ?? [] }
}

async function record(db, c, next, event, taskId = null) {
  const values = [
    c.tenant_id,
    c.request_id,
    next.phase,
    next.workflow ?? null,
    next.revisions,
    next.reason ?? null,
    taskId,
    JSON.stringify(event),
  ]
  await db.query(
    `UPDATE tenant_coordination SET phase=$3,workflow=$4,revisions=$5,reason=$6,
    task_id=$7,history=history||jsonb_build_array($8::jsonb),version=version+1,checked_at=clock_timestamp()
    WHERE ${key}`,
    values,
  )
  return next.phase
}

async function step(db, org, c, dispatch) {
  const next = await turn(org, c, {
    now: c.observed_at.getTime(),
    dispatch: async (request, scope) => (await dispatch(db, request, scope)).task,
    collect: async (tenant, request, id) => {
      const {
        rows: [task],
      } = await db.query('SELECT id,status,result,payload FROM tasks WHERE tenant_id=$1 AND id=$2', [
        tenant,
        id,
      ])
      if (!task || task.payload?.coordination_id !== request) return { reason: 'task_mismatch' }
      if (['queued', 'in_progress', 'paused'].includes(task.status)) return { waiting: true }
      if (task.status !== 'completed') return { reason: 'execution_needs_review' }
      const reply = receipt(task, c.phase === 'work' && c.history.some((e) => e.plan_digest))
      if (!reply) return { reason: 'invalid_receipt' }
      const run_id = task.result.foundation_runner.run_id
      const run = await db.query(
        "SELECT 1 FROM task_runs WHERE task_id=$1 AND run_id=$2 AND status='success' AND ended_at IS NOT NULL",
        [id, run_id],
      )
      if (!run.rowCount) return { reason: 'unverified_run' }
      return { reply, run_id }
    },
  })
  if (next === c) {
    await db.query('UPDATE tenant_coordination SET checked_at=clock_timestamp() WHERE ' + key, [
      org.tenant_id,
      c.request_id,
    ])
    return 'waiting'
  }
  return record(db, c, next, next.history.at(-1), next.task_id)
}

// One transition per tenant per sweep. A slow or faulty tenant cannot consume another tenant's slot.
export async function tickTenant(pool, registry, tenantId, dispatch) {
  const org = organization(registry, tenantId)
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    const {
      rows: [c],
    } = await db.query(
      `SELECT *,clock_timestamp() AS observed_at FROM tenant_coordination
      WHERE tenant_id=$1 AND NOT paused AND ${live}
        AND (reason IS DISTINCT FROM 'awaiting_confirmation' OR due_at<=clock_timestamp())
      ORDER BY checked_at,request_id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [tenantId],
    )
    let result = 'idle'
    if (c) {
      await db.query('SAVEPOINT handoff')
      try {
        result = await step(db, org, c, dispatch)
      } catch (error) {
        await db.query('ROLLBACK TO SAVEPOINT handoff')
        if (!error.status || error.status >= 500) {
          await db.query('UPDATE tenant_coordination SET checked_at=clock_timestamp() WHERE ' + key, [
            tenantId,
            c.request_id,
          ])
          await db.query('COMMIT')
          throw error
        }
        result = await record(
          db,
          c,
          { ...c, phase: 'escalated', reason: 'dispatch_rejected' },
          { phase: c.phase, reason: 'dispatch_rejected', at: new Date().toISOString() },
        )
      }
    }
    await db.query('COMMIT')
    return result
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  } finally {
    db.release()
  }
}
