import { test } from 'node:test'
import assert from 'node:assert/strict'
import { render } from '../../operations-audit/report.mjs'

const at = '2026-12-16T11:27:00Z'
const base = { at, healthy: true, coordinationEnabled: false, business: { opened: 0 },
  jobs: [], templates: [], findings: [], changes: [] }

test('监察报告使用北京时间，展示实际样本、失败和空回执，停用模板不计作应跑', () => {
  const html = render({ ...base,
    jobs: [{ name: 'sample', cadence: '每分钟', lastSeen: at, flags: ['ERROR'],
      day: { count: 7, failed: 1, timeouts: 2 },
      windows: [50, 100, 200].map(size => ({ size, total: 7, passed: 4, failed: 1, timeouts: 2, empty: 3 })) }],
    templates: [{ name: '停用示例', active: false, cron: '0 5 * * *', next: at }],
    findings: [{ subject: 'sample', level: 'warning', message: '测试错误', key: 'ERROR:sample', code: 'ERROR' }],
    changes: [{ kind: 'resolved', key: '已处理问题' }],
  })
  for (const fragment of ['2026-12-16 19:27', '测试错误', '已处理问题', '停用示例', '已停用', '空回执 3', '近 200', '业务产出未核实']) {
    assert.ok(html.includes(fragment), fragment)
  }
  assert.equal(html.match(/4 \/ 7/g).length, 3)
})

test('取证失败不显示正常或零产出，不嵌入外部资源和原始敏感字段', () => {
  const html = render({ ...base, healthy: null, business: null, error: 'sensitive',
    findings: [{ subject: '</script>', code: 'DATA_UNAVAILABLE', level: 'critical',
      message: '<img onerror="test">', key: 'x' }],
  })
  assert.match(html, /取证失败/)
  assert.match(html, /&lt;img/)
  assert.doesNotMatch(html, /<img|sensitive|src=|https?:\/\/|未发现异常/)
})
