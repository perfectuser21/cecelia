import { currentPlan, headOptions, workPlan } from './manager-intake.js'
// 生产心跳与企业试算共用此入口。每次只交接一棒，调用方在事务中保存返回的状态。
import { digest } from '../orchestrator/commander-decision.js'
import { advance, assignment, validateGoal } from './coordination.js'
import { requireFoundation as check, UUID } from './foundation-validation.js'

export function begin(org, input) {
  const goal = validateGoal(org, input)
  return {
    ...goal,
    tenant_id: org.tenant_id,
    org_digest: digest(org),
    phase: 'manager',
    paused: false,
    history: [],
    version: 1,
    revisions: 0,
    task_id: null,
  }
}

export async function turn(org, row, { now, dispatch, collect }) {
  check(org.tenant_id === row.tenant_id, 'coordination_tenant_mismatch')
  if (row.paused || ['done', 'escalated'].includes(row.phase)) return row
  const event = { phase: row.phase, at: new Date(now).toISOString(), task_id: row.task_id }
  function commit(next, extra, task_id = null) {
    return { ...next, task_id, version: row.version + 1, history: [...row.history, { ...event, ...extra }] }
  }
  const stop = (reason) => commit({ ...row, phase: 'escalated', reason }, { reason })
  if (row.org_digest !== digest(org)) return stop('organization_changed')
  if (new Date(row.due_at).getTime() <= now) return stop('deadline')
  const { tenant_id, request_id, department, phase, goal, version, history } = row
  if (row.task_id) {
    const result = await collect(tenant_id, request_id, row.task_id)
    if (result.waiting) return row
    if (result.reason) return stop(result.reason)
    const { reply, run_id } = result
    check(typeof run_id === 'string' && UUID.test(run_id), 'coordination_run_invalid')
    const next = advance(org, row, reply)
    if (next.phase === 'work') {
      try {
        const plan = workPlan(org, next, phase === 'head' ? reply : undefined)
        if (plan) {
          const reason = plan.mode === 'confirm' ? 'awaiting_confirmation' : null
          return commit({ ...next, reason }, { run_id, reply, ...plan })
        }
      } catch {
        return stop('work_plan_invalid')
      }
    }
    return commit(
      next,
      next.phase === 'escalated'
        ? {
            run_id,
            reason: next.reason,
            summary: typeof reply?.summary === 'string' ? reply.summary.slice(0, 2000) : undefined,
          }
        : { run_id, reply },
    )
  }
  let plan
  if (phase === 'work') {
    try {
      plan = currentPlan(org, row)
    } catch {
      return stop('work_plan_changed')
    }
    if (plan?.mode === 'confirm') {
      const last = history.at(-1)
      if (row.reason === 'awaiting_confirmation') return row
      if (
        last?.action !== 'confirmed' ||
        last.version !== version - 1 ||
        last.plan_digest !== plan.plan_digest
      )
        return commit({ ...row, reason: 'awaiting_confirmation' }, { ...plan })
    }
  }
  const role = assignment(org, row)
  const input = {
    request_id,
    department,
    phase,
    goal,
    version,
    history: structuredClone(history.map(({ input: _resolved, ...event }) => event)),
    due_at: new Date(row.due_at).toISOString(),
  }
  if (phase === 'head') Object.assign(input, headOptions(org, department))
  const task = await dispatch(
    {
      ...role,
      idempotency_key: digest([tenant_id, request_id, version]),
      input: plan ? plan.input : { coordination: input },
      title: '经营协作 · ' + phase,
    },
    { tenant_id, machine_id: org.machine_id, request_id },
  )
  check(
    typeof task?.id === 'string' &&
      UUID.test(task.id) &&
      task.tenant_id === tenant_id &&
      task.payload?.coordination_id === request_id,
    'coordination_dispatch_mismatch',
  )
  return commit(row, { task_id: task.id, action: 'assigned' }, task.id)
}
