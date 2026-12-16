function fail(reason) {
  const code = 'notion_goal_' + reason
  throw Object.assign(new Error(code), { code })
}
function uuid(value) {
  if (
    typeof value !== 'string' ||
    !/^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.test(value)
  )
    fail('invalid_id')
  return value.replaceAll('-', '').toLowerCase()
}
function plain(parts) {
  if (!Array.isArray(parts)) fail('incomplete_text')
  return parts
    .map((part) => {
      if (typeof part?.plain_text !== 'string') fail('incomplete_text')
      return part.plain_text
    })
    .join('')
}
function rich(value) {
  if (typeof value !== 'string' || value.length > 2000) fail('invalid_receipt')
  return { rich_text: value ? [{ type: 'text', text: { content: value } }] : [] }
}
async function collect(load) {
  const results = [],
    seen = new Set()
  let cursor
  for (;;) {
    const data = await load(cursor)
    if (
      !Array.isArray(data?.results) ||
      typeof data.has_more !== 'boolean' ||
      data.request_status?.type === 'incomplete'
    )
      fail('incomplete_list')
    results.push(...data.results)
    if (!data.has_more && !data.next_cursor) return results
    cursor = data.next_cursor
    if (!data.has_more || typeof cursor !== 'string' || !cursor || seen.has(cursor)) fail('invalid_cursor')
    seen.add(cursor)
  }
}

export function goalClient(source, token, fetchImpl = fetch) {
  const sourceId = source.data_source_id,
    sourceKey = uuid(sourceId)
  if (typeof token !== 'string' || !token.trim()) fail('missing_token')
  let scope = new Map()

  async function request(path, method = 'GET', body) {
    let response
    try {
      response = await fetchImpl('https://api.notion.com/v1/' + path, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: {
          Authorization: 'Bearer ' + token,
          'Notion-Version': '2025-09-03',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })
    } catch {
      fail('request_failed')
    }
    if (!response.ok) fail('http_' + response.status)
    try {
      return await response.json()
    } catch {
      fail('invalid_response')
    }
  }

  async function pages(day, { terminal = [] } = {}) {
    const current = new Map()
    scope = current
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) fail('invalid_day')
    const today = { property: '经营日', date: { equals: day } }
    const past = { property: '经营日', date: { before: day } }
    const filter = terminal.length
      ? {
          or: [
            today,
            {
              and: [
                past,
                { property: '同步状态', rich_text: { is_not_empty: true } },
                ...terminal.map((does_not_equal) => ({
                  property: '同步状态',
                  rich_text: { does_not_equal },
                })),
              ],
            },
            {
              and: [
                past,
                { property: '提交', checkbox: { equals: true } },
                { property: '同步状态', rich_text: { is_empty: true } },
              ],
            },
          ],
        }
      : today
    const rows = await collect((start_cursor) =>
      request('data_sources/' + sourceId + '/query', 'POST', {
        filter,
        page_size: 100,
        start_cursor,
      }),
    )
    const entries = rows.map((page) => {
      if (
        page.object !== 'page' ||
        page.parent?.type !== 'data_source_id' ||
        uuid(page.parent.data_source_id) !== sourceKey ||
        page.archived ||
        page.in_trash
      )
        fail('outside_source')
      return [
        uuid(page.id),
        {
          id: page.id,
          status: plain(page.properties?.同步状态?.rich_text ?? []),
          report: plain(page.properties?.经营回执?.rich_text ?? []),
        },
      ]
    })
    if (scope !== current) fail('stale_query')
    for (const [key, entry] of entries) current.set(key, entry)
    return rows
  }
  function checked(pageId) {
    return scope.get(uuid(pageId)) ?? fail('outside_source')
  }
  async function body(pageId) {
    const lines = []
    async function visit(id, depth) {
      if (depth > 32) fail('nesting_limit')
      const blocks = await collect((cursor) => {
        const query = new URLSearchParams({ page_size: '100' })
        if (cursor) query.set('start_cursor', cursor)
        return request('blocks/' + id + '/children?' + query)
      })
      for (const block of blocks) {
        const value = block[block.type]
        if (Array.isArray(value?.rich_text)) lines.push(plain(value.rich_text))
        else if (block.type === 'table_row') lines.push(value.cells.map(plain).join('\t'))
        else if (
          !['divider', 'table', 'column_list', 'column', 'synced_block', 'table_of_contents'].includes(
            block.type,
          )
        )
          fail('unsupported_block')
        if (block.has_children) await visit(uuid(block.id), depth + 1)
      }
    }
    await visit(checked(pageId).id, 0)
    return lines.join('\n')
  }
  async function write(pageId, status, report) {
    const entry = checked(pageId)
    if (entry.status === status && entry.report === report) return false
    await request('pages/' + entry.id, 'PATCH', {
      properties: { 同步状态: rich(status), 经营回执: rich(report) },
    })
    Object.assign(entry, { status, report })
    return true
  }
  return { pages, body, write }
}
