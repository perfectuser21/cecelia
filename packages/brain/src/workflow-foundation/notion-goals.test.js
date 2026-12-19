import { expect, it, vi } from 'vitest'
import { syncGoals } from './notion-goals.js'

const day = '2030-01-02'
function fixture() {
  const source = {
    tenant_id: 'a',
    department: 'sales',
    data_source_id: 'abc',
    department_label: '销售',
    mode: 'live',
  }
  const page = {
    id: 'one',
    parent: { data_source_id: 'abc' },
    properties: {
      指标: { title: [{ plain_text: '线索' }, { plain_text: '数' }] },
      经营日: { date: { start: day } },
      目标数: { number: 10 },
      已核实数: { number: null },
      部门: { select: { name: '销售' } },
      提交: { checkbox: true },
    },
  }
  const pages = [page]
  const client = {
    pages: vi.fn(async () => pages),
    body: vi.fn(async () => '只统计新客户'),
    write: vi.fn(),
  }
  const board = {
    read: vi.fn().mockRejectedValue({ code: 'coordination_not_found' }),
    open: vi.fn(async () => ({
      phase: 'done',
      history: [{ reply: { summary: '已分配' } }, { reply: { summary: '复核完毕' } }, {}],
    })),
  }
  return { options: { source, client, board, day }, page, pages }
}

it('试算和未提交均不派单，未填写的业绩保持未知', async () => {
  const { options, page } = fixture()
  const { client, source, board } = options
  source.mode = 'preview'
  expect(await syncGoals({ ...options, board: null })).toMatchObject({ preview: 1, written: 1 })
  expect(client.write).toHaveBeenCalledWith('one', '试算通过', expect.stringContaining('未填写'))
  source.mode = 'live'
  page.properties.提交.checkbox = false
  expect((await syncGoals(options)).waiting).toBe(1)
  expect(board.open).not.toHaveBeenCalled()
})

it('回写失败重试和换人编辑沿用原单，带入正文，回填最后摘要并保留人工输入', async () => {
  const { options, page } = fixture()
  const { client, board } = options
  const before = structuredClone(page.properties)
  client.write.mockRejectedValueOnce(new Error())
  expect((await syncGoals(options)).errors).toBe(1)
  page.last_edited_by = { id: 'Tatiana' }
  expect(await syncGoals(options)).toMatchObject({ live: 1, written: 1 })
  const [[first], [second]] = board.open.mock.calls
  expect(first).toEqual(second)
  expect(first).toMatchObject({
    department: 'sales',
    due_at: day + 'T15:59:59.999Z',
    request_id: expect.stringMatching(
      /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
    ),
  })
  expect(JSON.parse(first.goal)).toMatchObject({ 指标: '线索数', 正文: '只统计新客户', 目标数: 10 })
  expect(client.write).toHaveBeenLastCalledWith('one', '交接完成', '复核完毕')
  expect(page.properties).toEqual(before)
})

it('两页同名均不抢先开单，跨来源页不读写', async () => {
  const { options, page, pages } = fixture()
  pages.push({ ...page, id: 'two' }, { ...page, id: 'third', parent: { data_source_id: 'xyz' } })
  expect(await syncGoals(options)).toMatchObject({ invalid: 3, written: 2 })
  expect(options.client.write).not.toHaveBeenCalledWith('third', expect.anything(), expect.anything())
  expect(options.client.body).not.toHaveBeenCalled()
  expect(options.board.open).not.toHaveBeenCalled()
})

it('无效目标、部门不符、正文读取失败均不派单', async () => {
  const { options, page } = fixture()
  const p = page.properties
  p.目标数.number = -1
  expect((await syncGoals(options)).invalid).toBe(1)
  p.目标数.number = 2
  p.部门.select.name = '其他'
  expect((await syncGoals(options)).invalid).toBe(1)
  p.部门.select.name = '销售'
  options.client.body.mockRejectedValueOnce(new Error('private'))
  expect((await syncGoals(options)).errors).toBe(1)
  expect(options.board.open).not.toHaveBeenCalled()
})

it('已接收后改动正文不产生新身份，冲突不报成功', async () => {
  const { options } = fixture()
  const { board, client } = options
  await syncGoals(options)
  client.body.mockResolvedValueOnce('修改参数')
  board.open.mockRejectedValueOnce({ code: 'coordination_request_conflict' })
  expect(await syncGoals(options)).toMatchObject({ invalid: 1, live: 0 })
  expect(board.open.mock.calls[0][0].request_id).toBe(board.open.mock.calls[1][0].request_id)
  expect(client.write).toHaveBeenLastCalledWith('one', '提交冲突', expect.any(String))
})

it('已核实数变化不改请求，零目标不补量，取消提交仍回填原单', async () => {
  const { options, page } = fixture()
  const { board, client } = options
  await syncGoals(options)
  page.properties.已核实数.number = 2
  await syncGoals(options)
  expect(board.open.mock.calls[0][0].request_id).toEqual(board.open.mock.calls[1][0].request_id)
  page.properties.目标数.number = 0
  expect((await syncGoals(options)).waiting).toBe(1)
  page.properties.目标数.number = 10
  page.properties.提交.checkbox = false
  board.read.mockResolvedValue({
    phase: 'escalated',
    reason: 'deadline',
    history: [{ summary: '甲'.repeat(2000) }],
  })
  client.write.mockResolvedValue(false)
  expect(await syncGoals(options)).toMatchObject({ live: 1, written: 0 })
  expect(client.write.mock.calls.at(-1)[2]).toHaveLength(2000)
  expect(board.open).toHaveBeenCalledTimes(2)
})

it('首次提交带真实缺口，核实数变化后读取原单，跨日只做回填', async () => {
  const { options, page } = fixture()
  const { client, board } = options
  page.properties.已核实数.number = 9
  await syncGoals(options)
  const input = board.open.mock.calls[0][0]
  expect(JSON.parse(input.goal)).toMatchObject({ 提交时已核实数: 9, 提交时缺口: 1 })
  board.read.mockResolvedValue({ ...input, phase: 'escalated', history: [], reason: 'deadline' })
  page.properties.已核实数.number = 8
  await syncGoals(options)
  await syncGoals({ ...options, day: '2030-01-03' })
  expect(board.open).toHaveBeenCalledTimes(1)
  expect(client.write).toHaveBeenLastCalledWith('one', '需人工处理', 'deadline')
  expect(client.write).toHaveBeenCalledTimes(3)
  expect(client.pages.mock.calls.at(-1)[1]).toEqual({ terminal: ['交接完成', '需人工处理'] })
})
