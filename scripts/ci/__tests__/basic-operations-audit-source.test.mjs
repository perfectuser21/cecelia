import test from 'node:test'
import assert from 'node:assert/strict'
import { collect } from '../../operations-audit/source.mjs'

const row = { jobs: [{ name: 'x' }], runs: [], day: [], templates: [], at: '2026-12-16T11:27:00Z', business: { opened: null } }
const health = async () => Response.json({status: 'healthy'})
test('只读查询使用受限时间，容器状态不可读时保留台账', async () => {
  const result = await collect({ request: health, remote: async (cmd, input) => {
    if (cmd.includes('docker')) throw Error('private')
    assert.match(input, /BEGIN READ ONLY/)
    assert.match(input, /statement_timeout/)
    assert.match(input, /LIMIT 200/)
    assert.match(input, /INTERVAL '24 hours'/)
    assert.doesNotMatch(input, /\b(UPDATE|DELETE|INSERT|ALTER|DROP|COPY)\b/i)
    return JSON.stringify(row)
  } })
  assert.deepEqual(result, { ...row, healthy: true, coordinationEnabled: null })
})
test('健康探测异常不影响独立取证，配置未开启不等于读不到', async () => {
  for (const request of [async () => {throw Error('unreachable')}, async () => Response.json({status:'unhealthy'})]) {
    const snapshot = await collect({ request, remote: async cmd => cmd.includes('docker') ? 'false\n' : JSON.stringify(row) })
    assert.equal(snapshot.healthy, false)
    assert.equal(snapshot.coordinationEnabled, false)
  }
})
test('查询失败、非预期输出和空清单均报错且不带出原错误', async () => {
  for (const text of [null, 'private', '{"jobs":[]}']) {
    await assert.rejects(collect({ request: health, remote: async () => {
      if (!text) throw Error('private')
      return text
    } }), { message: '审计台账不可用' })
  }
})
