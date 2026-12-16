import { randomUUID } from 'node:crypto'
import { beforeEach, expect, it, vi } from 'vitest'
import { turn, begin } from './coordination-engine.js'
import { tenantBoard } from './coordination-board.js'
import { managerPlan } from './enterprise-intake.js'

vi.mock('./enterprise-intake.js', () => ({ managerPlan: vi.fn(), managerFields: () => [] }))
const role = { workflow_id: randomUUID(), release_id: randomUUID() }
const org = {
  tenant_id: 'a',
  machine_id: 'studio',
  manager: role,
  departments: { sales: { head: role, workflows: { search: role } } },
}
const now = Date.now()
const head = {
  ...begin(org, {
    request_id: randomUUID(),
    goal: '检索',
    department: 'sales',
    due_at: new Date(now + 60000).toISOString(),
  }),
  phase: 'head',
  task_id: randomUUID(),
}
const assign = (input) =>
  turn(org, head, {
    now,
    collect: async () => ({
      run_id: randomUUID(),
      reply: {
        summary: '按月',
        action: 'assign',
        workflow: 'search',
        ...(input === undefined ? {} : { input }),
      },
    }),
  })
const dispatch = vi.fn(async (_, { tenant_id, request_id }) => ({
  id: randomUUID(),
  tenant_id,
  payload: { coordination_id: request_id },
}))
const run = (row) => turn(org, row, { now, dispatch })
const plan = { key: 'search', mode: 'confirm', input: { period: 'month', count: 20 } }

beforeEach(() => {
  vi.clearAllMocks()
  managerPlan.mockReturnValue(plan)
})

it('未配置保持旧输入，不能夹带额外字段', async () => {
  managerPlan.mockReturnValue(null)
  expect((await assign({})).phase).toBe('escalated')
  await run(await assign())
  expect(dispatch.mock.calls[0][0].input.coordination.phase).toBe('work')
})

it('自动模式只派企业配置允许的版本和合并后输入', async () => {
  managerPlan.mockReturnValue({ ...plan, mode: 'auto' })
  const work = await assign({ period: 'month' })
  expect(managerPlan).toHaveBeenCalledWith('a', role, { period: 'month' })
  await run(work)
  expect(dispatch.mock.calls[0][0]).toMatchObject(role)
  expect(dispatch.mock.calls[0][0].input).toEqual(plan.input)
  managerPlan.mockImplementation(() => {
    throw Error('unknown')
  })
  expect((await assign()).phase).toBe('escalated')
  expect(dispatch).toHaveBeenCalledTimes(1)
})

it('待确认不派发，版本、所见摘要和配置均须一致，重复确认不产生额外事件', async () => {
  let row = await assign({ period: 'month' })
  expect(row.reason).toBe('awaiting_confirmation')
  expect(await run(row)).toBe(row)
  expect(dispatch).not.toHaveBeenCalled()
  const { plan_digest, input } = row.history.at(-1)
  expect(input).toEqual(plan.input)
  const pool = {
    query: vi.fn(async (sql, args) => {
      expect(args.slice(0, 2)).toEqual(['a', row.request_id])
      if (sql.startsWith('UPDATE')) {
        const event = JSON.parse(args[3])
        row = { ...row, reason: null, history: [...row.history, event], version: row.version + 1 }
      }
      return { rows: [row] }
    }),
  }
  const board = tenantBoard(pool, [org], 'a')
  const body = { version: row.version, plan_digest }
  const confirm = (data) => board.confirm(row.request_id, data)
  await expect(confirm({ ...body, version: 10 })).rejects.toThrow()
  await expect(confirm({ ...body, plan_digest: 'a'.repeat(64) })).rejects.toThrow()
  managerPlan.mockReturnValue({ ...plan, input: { count: 90 } })
  await expect(confirm(body)).rejects.toThrow()
  managerPlan.mockReturnValue(plan)
  await confirm(body)
  await confirm(body)
  expect(row.version).toBe(body.version + 1)
  managerPlan.mockReturnValue(null)
  expect((await run(row)).phase).toBe('escalated')
  expect(dispatch).not.toHaveBeenCalled()
  managerPlan.mockReturnValue(plan)
  await run(row)
  expect(dispatch.mock.calls[0][0].input).toEqual(plan.input)
})
