import { expect, it } from 'vitest'
import { humanPlan, managerFields, managerPlan, sourceFor, sourceTenantFor } from './enterprise-intake.js'

const role = {
  workflow_id: '00000000-0000-4000-8000-000000000001',
  release_id: '00000000-0000-4000-8000-000000000002',
}
const workflow = {
  ...role, key: 'search', manager: 'auto', phrases: ['搜视频'],
  defaults: { business: { count: 20, period: 'half' }, binding_key: 'operator-only' },
  fields: [
    { path: 'business.keyword', label: '关键词', type: 'text', prefixes: ['关键词'], required: true },
    { path: 'business.count', label: '数量', type: 'integer', min: 1, max: 100, prefixes: ['数量'] },
    { path: 'business.period', label: '周期', type: 'choice', options: { 近半年: 'half', 近一个月: 'month' } },
  ],
}
const db = '11111111-2222-4333-8444-555555555555'
const source = {
  source_database_id: db, source_tenant_id: 'team', tenant_id: 'a',
  since: '2025-01-01T00:00:00Z', workflows: [workflow],
}
const config = (...sources) => ({ CECELIA_ENTERPRISE_INTAKE: JSON.stringify(sources) })
const env = config(source)
const parameters = { business: { keyword: '西安', period: 'month' } }

it('未接入保留原入口，已接入的企业、来源和发布必须精确匹配', () => {
  const compact = db.replaceAll('-', '')
  expect(sourceTenantFor(db, { NOTION_TENANT_MAP: JSON.stringify({ [compact]: 'team' }) })).toBe('team')
  expect(sourceTenantFor(db, {})).toBe('default')
  expect(sourceFor(db, 'team', {})).toBeNull()
  expect(sourceFor(compact, 'team', env)).toMatchObject(source)
  expect(() => sourceFor(db, 'other', env)).toThrow()
  expect(managerFields('a', role, env)).toEqual(workflow.fields)
  expect(managerFields('b', role, env)).toBeNull()
  expect(managerPlan('b', role, {}, env)).toBeNull()
  expect(() => managerPlan('a', { ...role, release_id: role.workflow_id }, parameters, env)).toThrow()
  expect(() => managerPlan('a', role, {}, env)).toThrow()
})

it('经理和人工按同一字段表合并，确认策略独立，表单缺参可编辑', () => {
  const scope = sourceFor(db, 'team', env)
  const plan = managerPlan('a', role, parameters, env)
  expect(plan).toEqual({ key: 'search', mode: 'auto', input: {
    binding_key: 'operator-only', business: { keyword: '西安', period: 'month', count: 20 },
  } })
  expect(humanPlan(scope, '搜视频', JSON.stringify(parameters), 'search')).toMatchObject({
    key: 'search', mode: 'confirm', input: plan.input, ready: true,
  })
  expect(humanPlan(scope, '搜视频')).toMatchObject({
    ready: false, message: expect.stringContaining('关键词'), form: expect.stringContaining('数量'),
  })
  expect(() => humanPlan(scope, '搜视频', JSON.stringify(parameters))).toThrow()
  expect(() => humanPlan(scope, '搜视频', '', 'unknown')).toThrow()
})

it('配置含歧义、未知策略、保留字段或非法日期时关闭', () => {
  expect(() => sourceFor(db, 'team', config(source, source))).toThrow()
  expect(() => sourceFor(db, 'team', config({ ...source, since: '昨天' }))).toThrow()
  for (const variation of [{ human: 'yes' }, { manager: null }, { defaults: { business: { count: -1 } } },
    { fields: [{ path: 'business.tenant_id', label: '企业', type: 'text' }] }]) {
    const invalid = config({ ...source, workflows: [{ ...workflow, ...variation }] })
    expect(() => sourceFor(db, 'team', invalid)).toThrow()
  }
})

it('两个入口都拒绝越界参数、资源和策略注入、原型路径', () => {
  for (const extra of [{ binding_key: 'b' }, { mode: 'auto' }, { business: { keyword: 'a', count: 101 } },
    { business: { keyword: 'a', period: 'bad' } }, { business: { keyword: 'a', phone_selection: {} } },
    JSON.parse('{"__proto__":{"x":1}}')]) {
    const params = { ...parameters, ...extra }
    expect(() => managerPlan('a', role, params, env)).toThrow()
    expect(() => humanPlan(source, '搜视频', JSON.stringify(params), 'search')).toThrow()
  }
})

it('人工自动与经理确认可分别预设，编辑正文不会改掉下一单默认值', () => {
  const { manager: _manager, ...rest } = workflow
  const settings = config({ ...source, workflows: [{ ...rest, human: 'auto' }] })
  const scope = sourceFor(db, 'team', settings)
  const title = '搜视频近一个月，关键词：西安'
  const draft = humanPlan(scope, title)
  expect(draft).toMatchObject({ mode: 'auto', ready: true, input: { business: { period: 'month', count: 20 } } })
  expect(draft.form).not.toContain('operator-only')
  const edited = humanPlan(scope, title, draft.form.replace('数量：20', '数量：8'))
  expect(edited.input.business).toEqual({ keyword: '西安', period: 'month', count: 8 })
  expect(managerPlan('a', role, { business: { keyword: '上海' } }, settings)).toMatchObject({
    mode: 'confirm', input: { business: { count: 20, period: 'half' } },
  })
})

it('任一来源映射重复、同名流程或同路径参数不能上线', () => {
  const other = { ...source, source_database_id: 'a'.repeat(32) }
  const duplicate = { ...workflow, fields: [...workflow.fields, workflow.fields[0]] }
  for (const settings of [
    config(source, other), config(source, { ...source, tenant_id: 'b' }),
    config({ ...source, workflows: [workflow, workflow] }),
    config({ ...source, workflows: [duplicate] }),
    { CECELIA_ENTERPRISE_INTAKE: '{' },
  ]) expect(() => sourceFor(db, 'team', settings)).toThrow()
})
