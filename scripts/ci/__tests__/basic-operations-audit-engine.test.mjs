import test from 'node:test'
import assert from 'node:assert/strict'
import { audit } from '../../operations-audit/engine.mjs'

const at = '2026-12-16T11:00:00Z'
const earlier = seconds => new Date(Date.parse(at) - seconds * 1000).toISOString()
const name = 'sync'
const job = { name, cadence: '每分钟', intervalSec: 60, lastSeen: at, enabled: true }
const run = (i, outcome = 'pass') => ({ name, id: 'id-' + i, at: earlier(i), outcome, empty: false })
function snapshot(changes = {}) {
  return { at, healthy: true, jobs: [job], runs: [], templates: [], day: [], coordinationEnabled: null,
    business: { opened: null }, ...changes }
}

test('在线但最近三次连续异常，跨窗口计数不拿日累计冒充', () => {
  const runs = Array.from({ length: 201 }, (_, i) => run(i, i < 2 ? 'fail' : i === 2 ? 'timeout' : 'pass')).reverse()
  const day = [{ name, count: 315, failed: 2, timeouts: 1 }]
  const [result] = audit(snapshot({ runs, day })).jobs
  assert.deepEqual(result.flags, ['STREAK'])
  assert.equal(result.day.count, 315)
  assert.deepEqual(result.windows.map(w => w.passed), [47, 97, 197])
  assert.equal(result.windows[2].timeouts, 1)
  assert.equal(runs[0].id, 'id-200')
})

test('无回执、无心跳、设备离线与到期未建单分开记录', () => {
  const jobs = [{ ...job, lastSeen: earlier(301) }, { ...job, name: 'cold', lastSeen: null }]
  const plan = { name, cron: '* * * * *', active: true, next: earlier(601) }
  const result = audit(snapshot({ jobs, healthy: false, templates: [plan, { ...plan, name: 'old', active: false }] }))
  assert.deepEqual(result.jobs[0].flags, ['SILENT', 'NO_RUNS'])
  assert.deepEqual(result.jobs[1].flags, ['UNSEEN', 'NO_RUNS'])
  assert.equal(result.findings.filter(f => f.code === 'OVERDUE').length, 1)
  assert.ok(result.findings.some(f => f.code === 'BRAIN_DOWN'))
  assert.equal(new Set(result.findings.map(f => f.key)).size, result.findings.length)
})

test('空回执满百才提示，保留未知交接量，不传递原始记录', () => {
  const runs = Array.from({ length: 100 }, (_, i) => ({ ...run(i), empty: true, extra: 'do-not-copy' }))
  const result = audit(snapshot({ runs, coordinationEnabled: false }))
  assert.ok(result.jobs[0].flags.includes('EMPTY'))
  assert.ok(result.findings.some(f => f.code === 'COORDINATION_OFF'))
  assert.equal(result.business.opened, null)
  assert.ok(!JSON.stringify(result).includes('do-not-copy'))
  assert.ok(!audit(snapshot({ runs: runs.slice(1) })).jobs[0].flags.includes('EMPTY'))
})

test('不足 50 次按真实样本计数，既往失败单独提示，畸形输入拒绝', () => {
  const runs = [run(1), run(2, 'fail')]
  const day = [{ name, count: 2, failed: 1, timeouts: 0 }]
  const result = audit(snapshot({ runs, day })).jobs[0]
  assert.deepEqual(result.flags, ['ERROR'])
  assert.deepEqual(result.windows.map(w => w.total), [2, 2, 2])
  for (const change of [{ jobs: [] }, { jobs: [job, job] }, { runs: [run(1), run(1)] },
    { runs: [run(1, 'unknown')] }, { at: 'bad' }, { day: [{ name, count: 1, failed: 2, timeouts: 0 }] }]) {
    assert.throws(() => audit(snapshot(change)))
  }
})
