import { beforeEach, expect, it, vi } from 'vitest'
const mock = vi.hoisted(() => ({ notion: vi.fn(), free: vi.fn() }))
vi.mock('../db.js', () => ({ default: {} }))
vi.mock('../recurring-notion-sync.js', () => ({ notionReq: mock.notion, getToken: () => 'test' }))
vi.mock('../work-routing-store.js', () => ({ createRoutedTask: mock.free }))
import { ingestDelegatedPage, NOTION_TASKS_DB } from '../notion-push-sync.js'
import { GTD_DB_ID } from '../notion-gtd-sync.js'

const en = '11111111-2222-4333-8444-555555555555'
const zh = '21111111-2222-4333-8444-555555555555'
const ids = { workflow_id: '31111111-2222-4333-8444-555555555555', release_id: '41111111-2222-4333-8444-555555555555' }
const source = { source_database_id: GTD_DB_ID, source_tenant_id: 'local', tenant_id: 'north' }
const route = { ...ids, key: 'lookup', phrases: ['查库存'], defaults: { limit: 2 },
  fields: [{ path: 'limit', label: '数量', type: 'integer', min: 1, max: 10 }] }
const parent = database_id => ({ type: 'database_id', database_id })
const text = plain_text => [{ plain_text }]
const env = {
  QIUMI_DISPATCH_ENABLED: 'true', NOTION_TENANT_MAP: JSON.stringify({ [GTD_DB_ID]: 'local' }),
  CECELIA_ENTERPRISE_INTAKE: JSON.stringify([{ ...source, since: '2026-01-01T00:00:00Z', workflows: [route] }]),
  NOTION_FOUNDATION_SCOPES: JSON.stringify([{ ...source, machine_id: 'test', repo: 'one/work' }]),
}
const create = vi.fn()
beforeEach(() => {
  vi.clearAllMocks()
  create.mockResolvedValue({ task: { id: 'local-task' } })
})
async function run({ status = '委派', title = '查库存', marker = '', body = '', active = ids, config = env } = {}) {
  const page = { id: en, parent: parent(NOTION_TASKS_DB), properties: { Name: { title: text('外层标题') },
    Description: { rich_text: text('[zh:' + zh.replaceAll('-', '') + ']' + marker) } } }
  const original = { id: zh, created_time: '2026-12-10T00:00:00Z', parent: parent(GTD_DB_ID), properties: { 名称: { title: text(title) },
    备注: { rich_text: text(marker) }, 状态: { status: { name: status } },
    OpenClaw任务号: { rich_text: text('en:' + en.replaceAll('-', '')) } } }
  mock.notion.mockImplementation(async (_, path, method) => {
    if (method === 'PATCH') return {}
    if (path === '/pages/' + zh) return original
    if (path.startsWith('/blocks/')) return { has_more: false, results: body ?
      [{ type: 'paragraph', paragraph: { rich_text: text(body) } }] : [] }
    throw Error(path)
  })
  const query = async () => ({ rows: [{ ...active, target: 'test/lookup', environment: 'production',
    runtime: { profile_ref: { repo: 'one/work' } } }] })
  return ingestDelegatedPage({ query }, 'test', page, { env: config, createFoundationTask: create })
}
it('按中文原页匹配已发布版本，确认后使用编辑值和固定幂等键', async () => {
  expect(await run({ body: '数量：4' })).toMatchObject({ kind: 'workflow_dispatch' })
  expect(create.mock.calls[0][1]).toMatchObject({ ...ids, input: { limit: 4 }, idempotency_key: en, title: '查库存' })
})
it.each([
  { title: '随便处理' },
  { marker: '[workflow:other]' },
  { marker: '[workflow:lookup] [intake-draft:stale] [intake-auto]' },
  { active: { ...ids, release_id: zh } },
  { config: { ...env, NOTION_TENANT_MAP: '{}' } },
  { config: { ...env, NOTION_FOUNDATION_SCOPES: '[]' } },
  { body: '数量：99' },
])('拒绝不合规输入且不转自由任务 %#', async opts => {
  expect(await run(opts)).toMatchObject({ kind: 'blocked' })
  expect(mock.free).not.toHaveBeenCalled()
  expect(create).not.toHaveBeenCalled()
})

it('企业固定绑定走受信配置，员工无法填写或覆盖', async () => {
  const [company] = JSON.parse(env.CECELIA_ENTERPRISE_INTAKE)
  company.workflows[0].defaults.binding_key = 'fixed'
  const config = { ...env, CECELIA_ENTERPRISE_INTAKE: JSON.stringify([company]) }
  expect(await run({ config })).toMatchObject({ kind: 'workflow_dispatch' })
  expect(create.mock.calls[0][1].input.binding_key).toBe('fixed')
  expect(create.mock.calls[0][2].notionFoundation.managedBindingKey).toBe('fixed')
  expect(await run({ config, marker: '[workflow:lookup]', body: '{"binding_key":"user"}' })).toMatchObject({ kind: 'blocked' })
  expect(create).toHaveBeenCalledTimes(1)
})

it('自动派单改参后退回收集，原页再次委派即可按新值提交', async () => {
  const marker = '[workflow:lookup] [intake-draft:' + 'a'.repeat(64) + '] [intake-auto]'
  const body = '数量：5'
  await run({ marker, body })
  const edit = mock.notion.mock.calls.find(([, path, method]) => method === 'PATCH' && path === '/pages/' + zh)
  expect(edit?.[3].properties.状态.status.name).toBe('收集')
  const updated = edit[3].properties.备注.rich_text[0].text.content
  expect(updated).not.toContain('[intake-auto]')
  expect(await run({ marker: updated, body, status: '收集' })).toMatchObject({ kind: 'scheduled' })
  expect(create).not.toHaveBeenCalled()
  expect(await run({ marker: updated, body })).toMatchObject({ kind: 'workflow_dispatch' })
  expect(create.mock.calls[0][1].input.limit).toBe(5)
})
