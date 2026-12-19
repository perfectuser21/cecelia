import { parseArgs } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createServer } from 'node:net'
import { collect } from './source.mjs'
import { audit } from './engine.mjs'
import { render } from './report.mjs'
import { notify } from './notify.mjs'

function previous(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
    return { findings: [] }
  }
}

function replace(path, content) {
  const temp = path + '.' + randomUUID()
  writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
  renameSync(temp, path)
}

async function inspect(fixture) {
  try {
    const source = fixture ? JSON.parse(readFileSync(fixture, 'utf8')) : await collect()
    return audit(source)
  } catch {
    return {
      at: new Date().toISOString(), healthy: null, coordinationEnabled: null, business: { opened: null },
      jobs: [], templates: [], findings: [{ key: 'DATA_UNAVAILABLE', code: 'DATA_UNAVAILABLE',
        level: 'critical', subject: '监察取证', message: '账本不可用或快照不完整，原有异常保留，恢复后复验。' }],
    }
  }
}

function compareCatalog(report, prior) {
  const names = report.jobs.map(j => j.name)
  report.catalog = [...new Set([...(prior.catalog ?? []), ...names])]
  if (report.healthy === null) return
  for (const name of report.catalog) {
    if (!names.includes(name)) report.findings.push({
      key: 'REMOVED:' + name, code: 'REMOVED', level: 'warning', subject: name,
      message: '此前出现的调度已离开现役清单，请核实是否计划退役。',
    })
  }
}

function reconcile(report, prior) {
  const before = new Map(prior.findings.map(f => [f.key, f]))
  const after = new Map(report.findings.map(f => [f.key, f]))
  const changes = []
  for (const f of report.findings) {
    f.since = before.get(f.key)?.since ?? report.at
  }
  for (const [key, f] of after) {
    if (!before.has(key)) changes.push({ key, level: f.level, kind: 'opened' })
  }
  for (const [key, f] of before) {
    if (after.has(key)) continue
    const job = report.jobs.find(j => j.name === f.subject)
    const unknown = report.healthy === null ||
      (report.catalog?.includes(f.subject) && !job && f.code !== 'REMOVED') ||
      (f.code === 'COORDINATION_OFF' && report.coordinationEnabled === null) ||
      (f.code === 'STREAK' && job?.lastRun?.outcome !== 'pass')
    if (unknown) report.findings.push({ ...f, pending: true, message: '待复验 · ' + f.message.replace(/^待复验 · /, '') })
    else changes.push({ key, level: f.level, kind: 'resolved' })
  }
  return { ...report, changes }
}

async function main({ out, fixture, desktop }) {
  if (!out || (fixture && desktop)) throw new Error('需要指定 --out，离线复验禁止发送通知')
  process.umask(0o077)
  const dir = resolve(out)
  const history = join(dir, 'evidence')
  mkdirSync(history, { recursive: true, mode: 0o700 })
  const latest = join(dir, 'latest.json')
  const prior = previous(latest)
  const observation = await inspect(fixture)
  compareCatalog(observation, prior)
  const report = reconcile(observation, prior)
  const id = new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID()
  const json = JSON.stringify({ ...report, id })
  writeFileSync(join(history, id + '.json'), json, { flag: 'wx', mode: 0o600 })
  replace(join(dir, 'index.html'), render(report))
  replace(latest, json)
  if (desktop) {
    const receipt = join(dir, 'notified.json')
    // 本机通知的进度单独保存，通知进程失败时下一轮重新比较。
    const delivered = previous(receipt)
    const update = reconcile(structuredClone(report), delivered)
    notify(update, dir)
    replace(receipt, JSON.stringify({ id, findings: update.findings }))
  }
  if (report.healthy === null) process.exitCode = 2
  console.log(JSON.stringify({ id, jobs: report.jobs.length, findings: report.findings.length, changes: report.changes.length }))
}

const { values } = parseArgs({ options: {
  out: { type: 'string' }, fixture: { type: 'string' }, desktop: { type: 'boolean' },
} })
// 同一目录只允许一个写入者，进程异常退出后系统释放监听。
const lock = createServer()
const hash = createHash('sha256').update(resolve(values.out || '.')).digest('hex').slice(0, 24)
try {
  await new Promise((yes, no) => lock.once('error', no).listen('/tmp/cecelia-audit-' + hash + '.sock', yes))
  await main(values)
} catch {
  console.error('监察未完成，请检查输出目录、磁盘和并发实例。')
  process.exitCode = 1
} finally {
  lock.close()
}
