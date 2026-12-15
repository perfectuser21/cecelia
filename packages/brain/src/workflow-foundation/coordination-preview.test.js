import { it, expect } from 'vitest'
import { preview } from './coordination-preview.js'
const id = '12345678-1234-4234-8234-123456789abc'
const role = { workflow_id: id, release_id: id }
const orgs = ['a', 'b'].map((tenant_id) => ({
  tenant_id,
  machine_id: 'm',
  manager: role,
  departments: { sales: { head: role, workflows: { count: role } } },
}))
const goal = { request_id: id, department: 'sales', goal: '甲', due_at: '2030-01-01T00:00:00Z' }
const calls = []
const respond = ({ tenant_id, phase, goal }) => {
  calls.push([tenant_id, phase, goal])
  return {
    summary: goal,
    action: { manager: 'delegate', head: 'assign', work: 'deliver', review: 'accept', report: 'close' }[
      phase
    ],
    ...(phase === 'head' ? { workflow: 'count' } : {}),
    ...(phase === 'work' ? { evidence: ['record'] } : {}),
  }
}
it('企业接入试算：并存、断点、暂停、重放、平台汇总和截止', async () => {
  const trial = preview(orgs)
  trial.open('a', goal)
  trial.open('b', { ...goal, goal: '乙' })
  trial.open('a', goal)
  trial.pause('b', id, true)
  await trial.run(respond, { now: 0, steps: 2 })
  const reboot = preview(orgs, JSON.parse(JSON.stringify(trial.snapshot())))
  await reboot.run(respond, { now: 0 })
  expect(reboot.read('a', id).phase).toBe('done')
  expect(reboot.read('b', id).phase).toBe('manager')
  reboot.pause('b', id, false)
  await reboot.run(respond, { now: 0 })
  expect(calls.map((c) => c[2])).toEqual([...Array(5).fill('甲'), ...Array(5).fill('乙')])
  expect(reboot.counts()).toEqual(
    ['a', 'b'].map((tenant_id) => ({ tenant_id, phase: 'done', paused: false, count: 1 })),
  )
  const late = preview(orgs)
  late.open('a', goal)
  await late.run(respond, { now: Date.parse(goal.due_at) })
  expect(late.read('a', id).reason).toBe('deadline')
  expect(calls).toHaveLength(10)
})

it('与生产交接一致，部门收到本企业可选项，历史带原任务号与接单回执', async () => {
  const trial = preview(orgs)
  trial.open('a', goal)
  const seen = []
  await trial.run(
    (input) => {
      seen.push(input)
      return respond(input)
    },
    { now: 0 },
  )
  expect(seen[1].available_workflows).toEqual(['count'])
  expect(seen[1].history[0].action).toBe('assigned')
  expect(seen[1].history[1].task_id).toBe(seen[1].history[0].task_id)
  expect(seen[1].history[1].reply.action).toBe('delegate')
  expect(seen[1].version).toBe(3)
  expect(seen[1].history[1].run_id).toBeTruthy()
  expect(trial.read('a', id).history).toHaveLength(10)
})
