import { labels } from './labels.mjs'

const escape = value => String(value ?? '—').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c])
const clock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium',
})
const stamp = date => date && Number.isFinite(Date.parse(date)) ? clock.format(new Date(date)) : '未记录'
const levels = ['critical', 'warning', 'info']
const ranks = ['严重', '关注', '提示']
const name = id => Object.hasOwn(labels, id)
  ? escape(labels[id]) + '<small>' + escape(id) + '</small>' : escape(id)
const card = (label, value, note) => `<section>${label}<strong>${escape(value)}</strong><small>${escape(note)}</small></section>`

function table(title, headers, rows) {
  return `<h2>${title} <span>${rows.length}</span></h2>
    <div class="scroll"><table><thead><tr>${headers.map(h => '<th>' + h + '</th>').join('')}</tr></thead>
    <tbody>${rows.join('')}</tbody></table>
    <p class="none">没有对应记录</p></div>`
}

function row(rank, cells) {
  return `<tr data-rank="${rank}">${cells.map(c => '<td>' + c + '</td>').join('')}</tr>`
}

function sample(w) {
  if (!w?.total) return '无样本'
  return `<b>${escape(w.passed)} / ${escape(w.total)}</b>
    <small>失败 ${escape(w.failed)} · 超时 ${escape(w.timeouts)}</small><small>空回执 ${escape(w.empty)}</small>`
}

export function render(report) {
  const { jobs, templates, changes = [], findings } = report
  const missing = findings.some(f => f.code === 'DATA_UNAVAILABLE')
  const rankOf = f => levels.indexOf(f.level)
  const ordered = [...findings].sort((a, b) => rankOf(a) - rankOf(b))
  const rank = id => {
    const match = ordered.find(f => f.subject === id)
    return match ? rankOf(match) : 3
  }
  const total = key => missing ? '—' : jobs.reduce((sum, j) => sum + j.day[key], 0).toLocaleString('zh-CN')
  const added = changes.filter(c => c.kind === 'opened').length
  const resolved = changes.filter(c => c.kind === 'resolved').length
  const state = missing ? '取证失败' : report.healthy === true ? 'Brain 可用' : report.healthy === false ? 'Brain 不可用' : '状态未知'
  const mode = missing || report.coordinationEnabled == null ? '未知' : report.coordinationEnabled ? '已开启' : '已关闭'
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>运营监察 · ${stamp(report.at)}</title><style>${css}</style></head>
<body><main><header><div>CECELIA　/　独立监察</div><h1>调度与运行质量</h1>
<div>北京时间　${stamp(report.at)}　·　只读快照</div></header>
<div class="banner ${report.healthy && !missing ? '' : 'danger'}"><b>${state}</b>　${missing
    ? '本轮数据不可用，不能据此判定历史问题已恢复。'
    : `企业协调${mode}　·　全平台近 24 小时新建交接 ${escape(report.business?.opened ?? '未知')}　·　业务产出未核实`}</div>
<div class="cards">
${card('内置调度', missing ? '—' : jobs.length, missing ? '模板未知' : '另有周期模板 ' + templates.length + ' 项')}
${card('24 小时运行', total('count'), '按执行轮次统计')}
${card('24 小时失败', total('failed'), '超时另计')}
${card('24 小时超时', total('timeouts'), '未按时完成')}
${card('严重发现', ordered.filter(f => f.level === 'critical').length, '新增 ' + added + ' · 解除 ' + resolved + '（含提示）')}
</div>
<div class="tools"><input type="search" aria-label="搜索" placeholder="查名称、标识或问题">
<select aria-label="筛选"><option value="all">全部记录</option><option value="issues">严重与关注</option><option value="0">仅严重</option><option value="1">仅关注</option><option value="2">仅提示</option></select></div>
${table('本轮发现', ['级别', '对象', '判定依据'], ordered.map(f =>
    row(rankOf(f), ['<b>' + ranks[rankOf(f)] + '</b>', name(f.subject), escape(f.message) + '<small>' + escape(f.code) + (f.since ? ' · 本机首次发现 ' + stamp(f.since) : '') + '</small>'])))}
<details><summary>与上次对比　新增 ${added}　解除 ${resolved}</summary>
${changes.map(c => '<p>' + (c.kind === 'resolved' ? '解除' : '新增') + '　' + escape(c.key) + '</p>').join('')}</details>
<p>以下按通过数 / 实际样本数展示，最近轮次可以跨日。空回执可能与通过重叠。没有运行记录时需核查是否到期或按条件跳过。</p>
${table('调度清单', ['用途与标识', '登记频率与最近心跳', '24 小时', '近 50 轮', '近 100 轮', '近 200 轮'],
    [...jobs].sort((a, b) => rank(a.name) - rank(b.name)).map(j => row(rank(j.name), [
      name(j.name) + (j.lastError ? '<details><summary>最近异常记录</summary><small>' +
        stamp(j.lastError.at) + ' · ' + escape(j.lastError.id) + '</small></details>' : ''), escape(j.cadence) + '<small>' + stamp(j.lastSeen) + '</small>',
      escape(j.day.count) + ' 轮<small>失败 ' + escape(j.day.failed) + ' · 超时 ' + escape(j.day.timeouts) + '</small>',
      ...[50, 100, 200].map(size => sample(j.windows.find(w => w.size === size))),
    ])))}
${table('周期模板', ['模板名称', '状态', '计划表达式', '下次运行'], templates.map(t =>
    row(rank(t.name), [escape(t.name), t.active ? '已启用' : '已停用', escape(t.cron), t.active ? stamp(t.next) : '—'])))}
</main><script>
const input=document.querySelector('input'),select=document.querySelector('select');
function filter(){
  const q=input.value.toLowerCase().trim(), v=select.value;
  for(const el of document.querySelectorAll('tbody tr')){
    const r=el.dataset.rank;
    el.hidden=!(v==='all'||v===r||v==='issues'&&Number(r)<2)||!el.textContent.toLowerCase().includes(q);
  }
  for(const table of document.querySelectorAll('table')){
    table.parentElement.previousElementSibling.querySelector('span').textContent=table.querySelectorAll('tbody tr:not([hidden])').length;
  }
}
input.addEventListener('input',filter);
select.addEventListener('change',filter);
</script></body></html>`
}

const css = `
*{box-sizing:border-box}
body{margin:0;background:#f4f6f7;color:#162c40;font:14px/1.6 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1260px;margin:auto;padding:28px 4vw 80px}
header{border-radius:16px 16px 0 0;padding:25px 28px;background:#102e43;color:#d1e9f1;font-size:13px}
h1{color:white;margin:5px 0;font-size:30px}
.banner{padding:13px 26px;background:#d9f3ed;color:#115b54;border-radius:0 0 16px 16px}
.cards,.tools{display:flex;flex-wrap:wrap;gap:10px;margin-top:16px}
section,.scroll,details,input,select{border:1px solid #dce4ea;background:white;border-radius:12px}
section{flex:1 1 155px;padding:16px}
strong{display:block;font-size:28px}small{display:block;font-size:12px;color:#597084}
.tools{position:sticky;top:0;padding:10px 0;background:#f4f6f7;z-index:2}
input,select{font:inherit;color:inherit;padding:10px 14px}input{flex:1;min-width:160px}
h2{font-size:19px;margin:22px 0 10px}
span{font-size:13px;padding:3px 8px;border-radius:15px;background:#dde9ee}
.scroll{overflow:auto;max-height:64vh}
table{width:100%;border-collapse:collapse;text-align:left}
th,td{padding:12px 15px;border-bottom:1px solid #edf1f5;vertical-align:top}
th{position:sticky;top:0;background:#e4ecf0;font-size:13px;white-space:nowrap}
td{min-width:95px;overflow-wrap:anywhere}td small{min-width:108px}
td:first-child{min-width:115px}tr:hover{background:#f6fafc}
.danger,[data-rank="0"] td:first-child{background:#ffe7e1;color:#a62f25}
[data-rank="1"] td:first-child{background:#fff2cd;color:#8d5102}
details{margin:12px 0;padding:12px 16px;overflow-wrap:anywhere}
summary{cursor:pointer}p{color:#526979}.none{text-align:center}
table:has(tbody tr:not([hidden]))+.none{display:none}
@media print{.tools{display:none}.scroll{max-height:none;overflow:visible}th,td{padding:4px;position:static}tr{break-inside:avoid}}
`
