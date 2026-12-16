import { expect, it, vi } from 'vitest'
import { goalClient } from './notion-goal-client.js'

const source = { data_source_id: '11111111-1111-4111-8111-111111111111' }
const id = '22222222-2222-4222-8222-222222222222'
const other = '33333333-3333-4333-8333-333333333333'
const day = '2026-12-16'
const rich = (plain_text) => ({ rich_text: [{ plain_text }] })
const page = {
  object: 'page',
  id,
  parent: { type: 'data_source_id', ...source },
  properties: { 同步状态: rich('收到'), 经营回执: rich('一') },
}
const list = (results, next_cursor = null) => ({ results, has_more: !!next_cursor, next_cursor })
function mock(...responses) {
  const fetch = vi.fn(async () => Response.json(responses.shift()))
  return { fetch, client: goalClient(source, 'fixture', fetch) }
}
it('按经营日分页，保留完整页面，只写发生变化的回执并更新缓存', async () => {
  const { fetch, client } = mock(list([page], 'next'), list([{ ...page, id: other }]), page)
  expect(await client.pages(day)).toEqual([page, { ...page, id: other }])
  const [url, options] = fetch.mock.calls[0]
  expect(String(url)).toBe('https://api.notion.com/v1/data_sources/' + source.data_source_id + '/query')
  expect(options.headers['Notion-Version']).toBe('2025-09-03')
  expect(options.signal).toBeInstanceOf(AbortSignal)
  expect(JSON.parse(options.body).filter).toEqual({ property: '经营日', date: { equals: day } })
  expect(JSON.parse(fetch.mock.calls[1][1].body).start_cursor).toBe('next')
  await client.write(id, '收到', '一')
  expect(fetch).toHaveBeenCalledTimes(2)
  await client.write(id, '完成', '二')
  await client.write(id, '完成', '二')
  expect(fetch).toHaveBeenCalledTimes(3)
  const [target, patch] = fetch.mock.calls[2]
  expect(String(target)).toBe('https://api.notion.com/v1/pages/' + id)
  expect(patch.method).toBe('PATCH')
  expect(JSON.parse(patch.body)).toEqual({
    properties: {
      同步状态: { rich_text: [{ type: 'text', text: { content: '完成' } }] },
      经营回执: { rich_text: [{ type: 'text', text: { content: '二' } }] },
    },
  })
})
it('递归按原顺序读取正文和后续分页', async () => {
  const block = (text, has_children = false) => ({
    type: 'paragraph',
    id: other,
    paragraph: rich(text),
    has_children,
  })
  const { client, fetch } = mock(
    list([page]),
    list([block('甲', true)], 'a+b'),
    list([block('丙')]),
    list([block('乙')]),
  )
  await client.pages(day)
  expect(await client.body(id)).toBe('甲\n乙\n丙')
  expect(String(fetch.mock.calls[3][0])).toContain('/blocks/' + other.replaceAll('-', '') + '/children')
  expect(String(fetch.mock.calls[2][0])).toContain('start_cursor=a%2Bb')
})
it('新查询清空旧权限，跨源响应不保留部分权限', async () => {
  const { client, fetch } = mock(
    list([page]),
    list([]),
    list([page, { ...page, id: other, parent: { data_source_id: other } }]),
  )
  await client.pages(day)
  await expect(client.body(other)).rejects.toThrow()
  await client.pages(day)
  await expect(client.write(id, '完成', '二')).rejects.toThrow()
  await expect(client.pages(day)).rejects.toThrow()
  await expect(client.body(id)).rejects.toThrow()
  expect(fetch).toHaveBeenCalledTimes(3)
})
it('不接受缺失游标、重复游标或不支持的正文', async () => {
  const { client } = mock(
    list([page]),
    { results: [], has_more: true },
    list([], 'x'),
    list([], 'x'),
    list([{ type: 'unsupported' }]),
  )
  await client.pages(day)
  for (let i = 0; i < 3; i++) await expect(client.body(id)).rejects.toThrow()
})
it('错误信息不携带响应正文或网络异常原文', async () => {
  const { client, fetch } = mock()
  fetch
    .mockResolvedValueOnce(new Response('private', { status: 403 }))
    .mockRejectedValueOnce(Error('private'))
  await expect(client.pages(day)).rejects.toThrow('403')
  await expect(client.pages(day)).rejects.toThrow(/^notion_goal_request_failed$/)
})
it('查询达到服务端截断上限时拒绝整批结果', async () => {
  const { client, fetch } = mock({ ...list([page]), request_status: { type: 'incomplete' } })
  await expect(client.pages(day)).rejects.toThrow('incomplete_list')
  await expect(client.write(id, '收到', '二')).rejects.toThrow('outside_source')
  expect(fetch).toHaveBeenCalledTimes(1)
})
it('写失败不更新缓存，过长回执明确报错', async () => {
  const { client, fetch } = mock(list([page]), page)
  await client.pages(day)
  await expect(client.write(id, '收到', '字'.repeat(2001))).rejects.toThrow('invalid_receipt')
  fetch.mockResolvedValueOnce(new Response('', { status: 429 }))
  await expect(client.write(id, '收到', '二')).rejects.toThrow('429')
  expect(await client.write(id, '收到', '二')).toBe(true)
  expect(fetch).toHaveBeenCalledTimes(3)
})

it('跨日只用两层过滤并覆盖首次回写失败的已提交单', async () => {
  const { client, fetch } = mock(list([]))
  await client.pages(day, { terminal: ['交接完成', '需人工处理'] })
  const filter = JSON.parse(fetch.mock.calls[0][1].body).filter
  expect(filter.or).toHaveLength(3)
  const rules = filter.or[1].and.map((x) => x.rich_text?.does_not_equal).filter(Boolean)
  expect(rules).toEqual(['交接完成', '需人工处理'])
  expect(rules).not.toContain('提交冲突')
  for (const term of filter.or.slice(1)) expect(term.and.every((x) => x.property)).toBe(true)
  expect(filter.or.at(-1).and).toContainEqual({ property: '同步状态', rich_text: { is_empty: true } })
})
