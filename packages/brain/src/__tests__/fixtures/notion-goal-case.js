import { randomUUID } from 'node:crypto'
import { expect, vi } from 'vitest'
import { tickDailyGoals } from '../../workflow-foundation/notion-goal-runtime.js'

export function goalFixture(pool) {
  const source = {
    tenant_id: 'pilot',
    department: 'sales',
    department_label: '销售',
    mode: 'live',
    data_source_id: randomUUID(),
  }
  vi.stubEnv('CECELIA_NOTION_GOAL_SOURCES', JSON.stringify([source]))
  vi.stubEnv('NOTION_API_KEY', 'fixture')
  const day = new Date(Date.now() + 86400000).toISOString().slice(0, 10)
  const properties = {
    经营日: { date: { start: day } },
    指标: { title: [{ plain_text: '每日指标' }] },
    目标数: { number: 100 },
    已核实数: { number: null },
    部门: { select: { name: '销售' } },
    提交: { checkbox: true },
  }
  const page = {
    object: 'page',
    id: randomUUID(),
    parent: { type: 'data_source_id', data_source_id: source.data_source_id },
    properties,
  }
  const status = []
  const list = (results) => Response.json({ results, has_more: false })
  const request = async (url, options) => {
    if (url.endsWith('/query')) {
      expect(JSON.parse(options.body).filter.or[0].date.equals).toBe(day)
      return list([page])
    }
    if (new URL(url).pathname.endsWith('/children'))
      return list([{ type: 'paragraph', paragraph: { rich_text: [{ plain_text: '仅试算' }] } }])
    expect(options.method).toBe('PATCH')
    const patch = JSON.parse(options.body).properties
    expect(Object.keys(patch).sort()).toEqual(['同步状态', '经营回执'])
    status.push([patch.同步状态, patch.经营回执].map((p) => p.rich_text[0].text.content))
    return Response.json({})
  }
  async function sync() {
    vi.stubGlobal('fetch', request)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date(day + 'T02:00:00Z'))
      expect(await tickDailyGoals(pool)).toMatchObject({ ok: true, written: 1, invalid: 0 })
    } finally {
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  }
  return { sync, status, page }
}
