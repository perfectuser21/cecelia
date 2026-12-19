import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { notice } from '../../operations-audit/notify.mjs'
import { launchAgent } from '../../operations-audit/mac-service.mjs'

const cli = fileURLToPath(new URL('../../operations-audit/cli.mjs', import.meta.url))
test('断联、重复取证、取证失败和恢复都独立留证，不误报修复', t => {
  const root = mkdtempSync(join(tmpdir(), 'audit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fixture = join(root, 'source.json')
  const args = [cli, '--fixture', fixture, '--out', root]
  const at = new Date().toISOString()
  const data = { at, jobs: [{ name: 'job', cadence: '每分钟', intervalSec: 60, lastSeen: at, enabled: true }],
    templates: [], coordinationEnabled: null, business: { opened: null }, healthy: false, day: [], runs: [] }
  const latest = () => JSON.parse(readFileSync(join(root, 'latest.json'), 'utf8'))
  const check = () => {
    writeFileSync(fixture, JSON.stringify(data))
    execFileSync(process.execPath, args)
    return latest()
  }
  assert.ok(check().changes.some(c => c.kind === 'opened' && c.key.startsWith('BRAIN_DOWN')))
  assert.deepEqual(check().changes, [])
  writeFileSync(fixture, 'incomplete')
  assert.throws(() => execFileSync(process.execPath, args), e => e.status === 2)
  assert.ok(latest().findings.some(x => x.code === 'DATA_UNAVAILABLE'))
  assert.ok(!latest().changes.some(c => c.kind === 'resolved'))
  data.healthy = true
  assert.equal(check().changes.filter(c => c.kind === 'resolved').length, 2)
  assert.equal(readdirSync(join(root, 'evidence')).length, 4)
  assert.match(readFileSync(join(root, 'index.html'), 'utf8'), /html/i)
  data.jobs[0].name = 'second'
  assert.ok(check().findings.some(f => f.key === 'REMOVED:job'))
  assert.deepEqual(check().changes, [])
})

test('独立用户服务按整刻启动，日常无变化时静默，严重变化及日报可见', () => {
  const xml = launchAgent({ node: '/bin/node', root: '/a&b', out: '/c' })
  assert.match(xml, /a&amp;b\/cli.mjs/)
  assert.deepEqual([...xml.matchAll(/<integer>(\d+)<\/integer>/g)].map(m => m[1]), ['0','15','30','45'])
  const report = { jobs: [], findings: [], changes: [] }
  assert.equal(notice(report, false), '')
  assert.match(notice(report, true), /每日汇总/)
  report.changes.push({ key: 'BRAIN_DOWN:Brain', kind: 'resolved', level: 'critical' })
  assert.match(notice(report, false), /解除 Brain/)
})
