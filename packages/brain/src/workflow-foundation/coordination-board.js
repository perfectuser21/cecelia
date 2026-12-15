import { digest } from '../orchestrator/commander-decision.js'
import { onlyKeys, requireFoundation as check, UUID } from './contracts.js'
import { advance, assignment, organization } from './coordination.js'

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
    onlyKeys(input, ['request_id', 'goal', 'department', 'due_at'])
    const { request_id, goal, department, due_at } = input
    check(
      idOk(request_id) &&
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
  return { open, read, pause }
}

export async function boardCounts(pool) {
  return (
    await pool.query(`SELECT tenant_id,phase,paused,count(*)::int AS count FROM tenant_coordination
    GROUP BY tenant_id,phase,paused ORDER BY tenant_id,phase,paused`)
  ).rows
}

function handoff(row) {
  return {
    request_id: row.request_id,
    department: row.department,
    phase: row.phase,
    goal: row.goal,
    due_at: row.due_at.toISOString(),
    version: row.version,
    history: row.history,
  }
}

function receipt(task) {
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
  const at = new Date().toISOString()
  const event = { phase: c.phase, at, task_id: c.task_id }
  const stop = (reason) => record(db, c, { ...c, phase: 'escalated', reason }, { ...event, reason })
  if (c.org_digest !== digest(org)) return stop('organization_changed')
  if (c.expired) return stop('deadline')
  if (c.task_id) {
    const {
      rows: [task],
    } = await db.query(
      `SELECT id,status,result,payload FROM tasks
      WHERE tenant_id=$1 AND id=$2`,
      [org.tenant_id, c.task_id],
    )
    if (!task || task.payload?.coordination_id !== c.request_id) return stop('task_mismatch')
    if (['queued', 'in_progress'].includes(task.status)) {
      await db.query('UPDATE tenant_coordination SET checked_at=clock_timestamp() WHERE ' + key, [
        org.tenant_id,
        c.request_id,
      ])
      return 'waiting'
    }
    if (task.status !== 'completed') return stop('execution_needs_review')
    const reply = receipt(task)
    if (!reply) return stop('invalid_receipt')
    const run = await db.query(
      "SELECT 1 FROM task_runs WHERE task_id=$1 AND run_id=$2 AND status='success' AND ended_at IS NOT NULL",
      [task.id, task.result.foundation_runner.run_id],
    )
    if (!run.rowCount) return stop('unverified_run')
    const next = advance(org, c, reply)
    return record(db, c, next, {
      ...event,
      run_id: task.result?.foundation_runner?.run_id,
      ...(next.phase === 'escalated'
        ? { reason: next.reason, summary: reply?.summary?.slice?.(0, 2000) }
        : { reply }),
    })
  }
  const role = assignment(org, c)
  const input = handoff(c)
  if (c.phase === 'head') input.available_workflows = Object.keys(org.departments[c.department].workflows)
  const idempotency_key = digest([org.tenant_id, c.request_id, c.version])
  const { task } = await dispatch(
    db,
    { ...role, idempotency_key, input: { coordination: input }, title: '经营协作 · ' + c.phase },
    { tenant_id: org.tenant_id, machine_id: org.machine_id, request_id: c.request_id },
  )
  check(
    idOk(task?.id) && task.tenant_id === org.tenant_id && task.payload?.coordination_id === c.request_id,
    'coordination_dispatch_mismatch',
  )
  return record(db, c, c, { ...event, task_id: task.id, action: 'assigned' }, task.id)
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
      `SELECT *,due_at<=clock_timestamp() AS expired FROM tenant_coordination
      WHERE tenant_id=$1 AND NOT paused AND ${live} ORDER BY checked_at,request_id LIMIT 1 FOR UPDATE SKIP LOCKED`,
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
