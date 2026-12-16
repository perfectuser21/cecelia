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
