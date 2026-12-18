import { expect, it } from 'vitest'
import { organization, advance, assignment } from './coordination.js'

const role = (n) => ({
  workflow_id: '00000000-0000-4000-8000-00000000000' + n,
  release_id: '00000000-0000-4000-9000-00000000000' + n,
})
const tenant = {
  tenant_id: 'a',
  machine_id: 'studio',
  manager: role(1),
  departments: { sales: { head: role(2), workflows: { count: role(3) } } },
}
const base = { department: 'sales', phase: 'manager', history: [], goal: '核算', version: 1 }
const reply = (action, fields = {}) => ({ action, summary: '提交', ...fields })
it('租户由受管组织决定，重名和未登记岗位拒绝', () => {
  expect(() => organization([tenant, tenant], 'a')).toThrow()
  expect(() => organization([tenant], 'b')).toThrow()
  expect(() => assignment(tenant, { ...base, department: 'toString' })).toThrow()
  expect(() => assignment(tenant, { ...base, phase: 'work', workflow: 'other' })).toThrow()
})
it('下属交付后先验收，不能跳过负责人直接完成', () => {
  let c = advance(tenant, base, reply('delegate'))
  expect(c.phase).toBe('head')
  c = advance(tenant, c, reply('assign', { workflow: 'count' }))
  expect(assignment(tenant, c)).toEqual(role(3))
  expect(advance(tenant, c, reply('deliver')).phase).toBe('escalated')
  c = advance(tenant, c, reply('deliver', { evidence: ['readback:1'] }))
  expect(c.phase).toBe('review')
  expect(advance(tenant, c, reply('done')).phase).not.toBe('done')
  c = advance(tenant, c, reply('accept'))
  expect(c.phase).toBe('report')
  expect(advance(tenant, c, reply('close')).phase).toBe('done')
})
it('已读和空回复不产生回信；返工有上限，消息不得切换租户', () => {
  for (const r of [null, reply('ack'), reply('delegate', { tenant_id: 'b' })])
    expect(advance(tenant, base, r).phase).toBe('escalated')
  const review = { ...base, phase: 'review', workflow: 'count' }
  expect(advance(tenant, review, reply('revise')).phase).toBe('work')
  expect(advance(tenant, { ...review, revisions: 2 }, reply('revise')).phase).toBe('escalated')
})
