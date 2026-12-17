import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { existsSync, writeFileSync } from 'node:fs'
import { labels } from './labels.mjs'

export function notice(report, daily) {
  const changes = report.changes.filter(c => c.level !== 'info')
  if (!daily && !changes.length) return ''
  const open = report.findings.filter(f => f.level !== 'info' && !f.pending)
  const critical = open.filter(f => f.level === 'critical').length
  const top = open.sort((a, b) => Number(b.level === 'critical') - Number(a.level === 'critical'))
    .slice(0, 2).map(f => labels[f.subject] || f.subject).join('、')
  const added = changes.filter(c => c.kind === 'opened').length
  const summary = daily ? '每日汇总 · ' + report.jobs.length + ' 项调度' : '新增 ' + added + '，解除 ' + (changes.length - added)
  const recovered = changes.filter(c => c.kind === 'resolved').map(c => c.key.split(':').slice(1).join(':'))
  const reason = recovered.length ? '。解除 ' + (labels[recovered[0]] || recovered[0]) : ''
  return summary + '。严重 ' + critical + ' 项，预警 ' + (open.length - critical) + ' 项。' + top + reason
}

export function notify(report, dir) {
  const bj = new Date(Date.now() + 8 * 3600000).toISOString()
  const marker = join(dir, 'daily-' + bj.slice(0, 10))
  const daily = bj.slice(11, 13) === '09' && !existsSync(marker)
  const body = notice(report, daily)
  if (!body) return
  const result = spawnSync('/usr/bin/osascript', ['-', body.slice(0, 180)], {
    input: 'on run argv\n display notification (item 1 of argv) with title "Cecelia 运营监察"\nend run',
    timeout: 8000, stdio: ['pipe', 'ignore', 'ignore'],
  })
  if (result.status !== 0) throw new Error('本机通知失败')
  if (daily) writeFileSync(marker, bj, { flag: 'wx', mode: 0o600 })
}
