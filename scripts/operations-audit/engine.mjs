const natural = n => Number.isSafeInteger(n) && n >= 0
const named = n => typeof n === 'string' && n.trim().length > 0
const timestamp = s => named(s) && /^\d{4}-\d{2}-\d{2}T.*(?:Z|\+00:00)$/.test(s) && Number.isFinite(Date.parse(s))

function check(valid) {
  if (!valid) throw new TypeError('调度审计快照缺失或格式不符')
}

function sample(rows, size) {
  const batch = rows.slice(0, size)
  return {
    size, total: batch.length,
    passed: batch.filter(r => r.outcome === 'pass').length,
    failed: batch.filter(r => r.outcome === 'fail').length,
    timeouts: batch.filter(r => r.outcome === 'timeout').length,
    empty: batch.filter(r => r.empty).length,
  }
}

function indexEvidence(runs, day) {
  const histories = new Map()
  const totals = new Map()
  const ids = new Set()
  for (const { name, at, outcome, empty, id } of runs) {
    check(named(name) && timestamp(at) && ['pass', 'fail', 'timeout'].includes(outcome)
      && typeof empty === 'boolean' && named(id) && !ids.has(id))
    ids.add(id)
    if (!histories.has(name)) histories.set(name, [])
    histories.get(name).push({ id, at, outcome, empty })
  }
  for (const { name, count, failed, timeouts } of day) {
    check(named(name) && !totals.has(name) && [count, failed, timeouts].every(natural)
      && failed + timeouts <= count)
    totals.set(name, { count, failed, timeouts })
  }
  return { histories, totals }
}

export function audit(snapshot) {
  const { at, healthy, coordinationEnabled, business, jobs, templates, runs, day } = snapshot
  check(timestamp(at) && typeof healthy === 'boolean' && [true, false, null].includes(coordinationEnabled)
    && business && (business.opened === null || natural(business.opened))
    && [jobs, templates, runs, day].every(Array.isArray) && jobs.length > 0)
  const now = Date.parse(at)
  const findings = []
  const add = (code, level, subject, message) => {
    findings.push({ key: code + ':' + subject, code, level, subject, message })
  }
  if (!healthy) add('BRAIN_DOWN', 'critical', 'Brain', '健康检查未通过，请独立复核服务与链路。')
  if (coordinationEnabled === false) add('COORDINATION_OFF', 'info', 'tenant-coordination', '企业调度关闭，轮询成功不代表经理已执行。')

  const { histories, totals } = indexEvidence(runs, day)
  const names = new Set()
  const inspected = jobs.map(({ name, cadence, intervalSec, enabled, lastSeen }) => {
    check(named(name) && !names.has(name) && typeof cadence === 'string' && typeof enabled === 'boolean'
      && (intervalSec === null || (natural(intervalSec) && intervalSec > 0))
      && (lastSeen === null || timestamp(lastSeen)))
    names.add(name)
    const rows = histories.get(name) ?? []
    rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    const windows = [50, 100, 200].map(size => sample(rows, size))
    const counts = totals.get(name) ?? { count: 0, failed: 0, timeouts: 0 }
    const flags = []
    function flag(code, level, message) {
      flags.push(code)
      add(code, level, name, message)
    }
    if (enabled) {
      if (!lastSeen) flag('UNSEEN', 'warning', '未观测到调度心跳，需核实是否已启动。')
      else if (intervalSec && now - Date.parse(lastSeen) >= 1000 * Math.max(300, intervalSec * 5)) {
        flag('SILENT', 'warning', '心跳已迟于五个间隔且至少五分钟，请核实是否漏跑。')
      }
      if (!counts.count) flag('NO_RUNS', 'info', '24 小时无运行明细，需区分未到期、条件跳过和采集缺失。')
    }
    const firstPass = rows.findIndex(row => row.outcome === 'pass')
    const streak = firstPass === -1 ? rows.length : firstPass
    if (streak >= 3) flag('STREAK', 'critical', '最近至少连续 ' + streak + ' 轮失败或超时，请复核最近的错误和实际交付。')
    else if (counts.failed || counts.timeouts) {
      flag('ERROR', 'warning', '24 小时内失败 ' + counts.failed + ' 轮，超时 ' + counts.timeouts + ' 轮。')
    }
    if (windows[1].empty === 100) flag('EMPTY', 'info', '近 100 次均为空回执，不能据此确认业务产出。')
    return { name, cadence, enabled, lastSeen, day: counts, windows, flags, lastRun: rows[0] ?? null, lastError: rows.find(r => r.outcome !== 'pass') ?? null }
  })

  const overdue = new Set()
  const plans = templates.map(({ name, active, cron, next }) => {
    check(named(name) && typeof active === 'boolean' && typeof cron === 'string' && (next === null || timestamp(next)))
    if (active && next && now - Date.parse(next) > 600_000 && !overdue.has(name)) {
      overdue.add(name)
      add('OVERDUE', 'warning', name, '启用的周期模板已超过计划时间十分钟，需核对建单回执。')
    }
    return { name, active, cron, next }
  })
  return { at, healthy, jobs: inspected, templates: plans, business: { opened: business.opened }, coordinationEnabled, findings }
}
