import { randomUUID } from 'node:crypto'
import { it, vi, expect, afterEach } from 'vitest'
import { tickDailyGoals } from './notion-goal-runtime.js'

const source = {
  tenant_id: 'one',
  department: 'sales',
  department_label: '销售',
  data_source_id: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
  mode: 'preview',
}
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})
it('默认关闭，未知模式、重复绑定和无组织的正式入口在网络访问前拒绝', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  vi.stubEnv('CECELIA_NOTION_GOAL_SOURCES', '')
  vi.stubEnv('CECELIA_COORDINATION_ORGS', '[]')
  expect(await tickDailyGoals(null)).toMatchObject({ ok: true, sources: 0 })
  for (const sources of [
    [{ ...source, mode: 'other' }],
    [source, { ...source, tenant_id: 'two' }],
    [{ ...source, mode: 'live' }],
  ]) {
    vi.stubEnv('CECELIA_NOTION_GOAL_SOURCES', JSON.stringify(sources))
    await expect(tickDailyGoals(null)).rejects.toThrow()
  }
  expect(fetch).not.toHaveBeenCalled()
})
it('单个企业读取失败时继续处理下一家，试算不调用数据库', async () => {
  vi.stubEnv(
    'CECELIA_NOTION_GOAL_SOURCES',
    JSON.stringify([
      source,
      { ...source, tenant_id: 'two', data_source_id: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb' },
    ]),
  )
  vi.stubEnv('NOTION_API_KEY', 'fixture')
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(Error('offline'))
    .mockResolvedValueOnce(Response.json({ results: [], has_more: false }))
  vi.stubGlobal('fetch', fetch)
  const db = { query: vi.fn() }
  expect(await tickDailyGoals(db)).toMatchObject({ ok: false, errors: 1, sources: 2 })
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(db.query).not.toHaveBeenCalled()
})

const sales = { department: 'sales', department_label: '销售' }
const shared = {
  tenant_id: source.tenant_id,
  data_source_id: source.data_source_id,
  mode: 'preview',
  departments: [sales, { department: 'content', department_label: '内容' }],
}

it('拒绝混用两种绑定、空部门表、重复标签或部门编号', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  vi.stubEnv('NOTION_API_KEY', 'fixture')
  for (const config of [
    { ...shared, ...sales },
    { ...shared, departments: [] },
    { ...shared, departments: [sales, { ...sales, department: 'other' }] },
    { ...shared, departments: [sales, { ...sales, department_label: '另一部门' }] },
  ]) {
    vi.stubEnv('CECELIA_NOTION_GOAL_SOURCES', JSON.stringify([config]))
    await expect(tickDailyGoals(null)).rejects.toThrow()
  }
  expect(fetch).not.toHaveBeenCalled()
})

it('企业表只查询一次，跨部门同名指标独立试算，重复和未匹配行各自收到提示', async () => {
  vi.stubEnv('CECELIA_NOTION_GOAL_SOURCES', JSON.stringify([shared]))
  vi.stubEnv('NOTION_API_KEY', 'fixture')
  const rows = [
    ['销售', '线索'],
    ['内容', '线索'],
    ['销售', '转化'],
    ['销售', '转化'],
    ['未知', '线索'],
    [null, '线索'],
  ]
  const ids = rows.map(() => randomUUID())
  const receipts = new Map()
  let queries = 0
  vi.stubGlobal('fetch', async (url, options) => {
    if (url.endsWith('/query')) {
      queries++
      const day = JSON.parse(options.body).filter.date.equals
      const results = rows.map(([name, plain_text], i) => ({
        object: 'page',
        id: ids[i],
        parent: { type: 'data_source_id', data_source_id: shared.data_source_id },
        properties: {
          经营日: { date: { start: day } },
          指标: { title: [{ plain_text }] },
          部门: { select: name ? { name } : null },
          目标数: { number: i + 1 },
          已核实数: { number: null },
          提交: { checkbox: true },
        },
      }))
      return Response.json({ results, has_more: false })
    }
    if (options.method === 'PATCH') {
      const p = JSON.parse(options.body).properties
      receipts.set(url.split('/').pop(), [p.同步状态, p.经营回执].map((v) => v.rich_text[0].text.content))
      return Response.json({})
    }
    return Response.json({ results: [], has_more: false })
  })
  expect(await tickDailyGoals(null)).toMatchObject({ ok: true, pages: 6, invalid: 4, written: 6 })
  expect(queries).toBe(1)
  for (const i of [0, 1])
    expect(receipts.get(ids[i])).toEqual(['试算通过', expect.stringContaining('目标 ' + (i + 1))])
  for (const i of [2, 3]) expect(receipts.get(ids[i])[0]).toBe('指标重复')
  for (const i of [4, 5]) expect(receipts.get(ids[i]).join('')).toContain('部门')
})
