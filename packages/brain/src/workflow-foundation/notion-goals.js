import { createHash } from 'node:crypto'

const phases = {
  manager: '经理接单',
  head: '部门分配',
  work: '执行中',
  review: '复核中',
  report: '汇报中',
  done: '交接完成',
  escalated: '需人工处理',
}
const compact = (id) => id?.replaceAll('-', '').toLowerCase()

// UUIDv8。页号、编辑人和可修改的参数不参与身份计算。
function requestId(source, day, metric) {
  const key = ['notion-goals', source.tenant_id, source.department, day, metric]
  const bytes = createHash('sha256').update(JSON.stringify(key)).digest()
  bytes[6] = 0x80 | (bytes[6] & 15)
  bytes[8] = 0x80 | (bytes[8] & 63)
  return [0, 4, 6, 8, 10].map((start, i) => bytes.toString('hex', start, [4, 6, 8, 10, 16][i])).join('-')
}

function progress(row) {
  const status = row.paused ? '已暂停' : phases[row.phase]
  if (!Object.hasOwn(phases, row.phase)) throw new Error('notion_goal_phase_invalid')
  const last = row.history.findLast((event) => event.summary || event.reply?.summary)
  const report = [row.reason, last?.summary ?? last?.reply?.summary].filter(Boolean).join(' · ')
  return ['live', status, report.slice(0, 2000) || '暂无交接摘要']
}

async function processGoal({ source, client, board, day }, { id, properties: p }, title, key, duplicate) {
  if (duplicate) return ['invalid', '指标重复', '同一经营日请只保留一条同名指标。']
  const target = p.目标数?.number
  const actual = p.已核实数?.number
  const submitted = p.提交?.checkbox
  if (
    !key ||
    p.部门?.select?.name !== source.department_label ||
    !Number.isSafeInteger(target) ||
    target < 0 ||
    typeof submitted !== 'boolean' ||
    !(actual === null || (Number.isSafeInteger(actual) && actual >= 0))
  ) {
    return ['invalid', '待修正', '请核对指标、部门和提交框。目标数须为非负整数，已核实数可留空或填非负数。']
  }
  const request_id = requestId(source, day, key)
  if (source.mode === 'live' && (!submitted || target === 0 || actual >= target)) {
    try {
      return progress(await board.read(request_id))
    } catch (error) {
      if (error.code !== 'coordination_not_found') throw error
    }
  }
  if (target === 0) return ['waiting', '不补量', '目标为零，未创建交接单。']
  if (actual >= target) return ['waiting', '无需补量', '按填写的已核实数已达到目标，未派单。']
  const body = await client.body(id)
  if (typeof body !== 'string') throw new Error('notion_goal_body_invalid')
  const goal = JSON.stringify({
    经营日: day,
    指标: title,
    目标数: target,
    正文: body,
    提交时已核实数: actual,
    提交时缺口: actual === null ? null : target - actual,
  })
  if (goal.length > 4000) return ['invalid', '待修正', '目标和正文合计过长，请精简后重试。']
  const report = '目标 ' + target + '，已核实 ' + (actual ?? '未填写') + '。未派单。'
  if (source.mode === 'preview') return ['preview', '试算通过', report]
  if (!submitted) return ['waiting', '待提交', '勾选提交后接收新目标，取消勾选不会撤销已有交接。']
  const existing = await board.read(request_id).catch((error) => {
    if (error.code !== 'coordination_not_found') throw error
    return null
  })
  if (existing) {
    const prior = JSON.parse(existing.goal)
    if (prior.经营日 !== day || prior.指标 !== title || prior.目标数 !== target || prior.正文 !== body)
      return ['invalid', '提交冲突', '该指标已有不同内容的交接单，请核对原单。']
    return progress(existing)
  }
  const row = await board.open({
    request_id,
    goal,
    department: source.department,
    due_at: day + 'T15:59:59.999Z',
  })
  return progress(row)
}

export async function syncGoals(options) {
  const { source, client, board, day } = options
  if (
    !['preview', 'live'].includes(source.mode) ||
    (source.mode === 'live' && !board) ||
    !source.data_source_id ||
    !source.tenant_id ||
    !source.department ||
    !source.department_label ||
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    new Date(day).toISOString().slice(0, 10) !== day
  )
    throw new Error('notion_goal_scope_invalid')

  const pending =
    source.mode === 'live'
      ? [
          phases.manager,
          phases.head,
          phases.work,
          phases.review,
          phases.report,
          '已暂停',
          '同步异常',
          '待提交',
          '试算通过',
          '待修正',
          '无需补量',
          '不补量',
          '指标重复',
        ]
      : []
  const pages = await client.pages(day, pending)
  const counts = { pages: pages.length, preview: 0, waiting: 0, live: 0, invalid: 0, errors: 0, written: 0 }
  const entries = []
  const seen = new Set()
  const duplicates = new Set()
  for (const page of pages) {
    const p = page?.properties
    const date = p?.经营日?.date?.start
    if (
      !page?.id ||
      page.archived ||
      page.in_trash ||
      (date !== day && !(source.mode === 'live' && /^\d{4}-\d{2}-\d{2}$/.test(date) && date < day)) ||
      p.经营日.date.end ||
      compact(page.parent?.data_source_id) !== compact(source.data_source_id)
    ) {
      counts.invalid++
      continue
    }
    const title =
      p.指标?.title
        ?.map((part) => part.plain_text)
        .join('')
        .trim() ?? ''
    const key = title.normalize('NFKC').replace(/\s+/gu, ' ').toLowerCase()
    if (date < day) {
      if (!key || p.部门?.select?.name !== source.department_label) continue
      try {
        const old = await board.read(requestId(source, date, key))
        const [, status, report] = progress(old)
        if ((await client.write(page.id, status, report)) !== false) counts.written++
      } catch (error) {
        if (error.code !== 'coordination_not_found') counts.errors++
      }
      continue
    }
    if (key && seen.has(key)) duplicates.add(key)
    seen.add(key)
    entries.push({ page, title, key })
  }

  for (const { page, title, key } of entries) {
    let result
    try {
      result = await processGoal(options, page, title, key, duplicates.has(key))
    } catch (error) {
      result =
        error?.code === 'coordination_request_conflict'
          ? ['invalid', '提交冲突', '该指标已有不同内容的交接单，请核对原单。']
          : ['errors', '同步异常', '交接状态尚未确认，将在下次同步重试。']
    }
    const [kind, status, report] = result
    counts[kind]++
    try {
      if ((await client.write(page.id, status, report)) !== false) counts.written++
    } catch {
      counts.errors++
    }
  }
  return counts
}
