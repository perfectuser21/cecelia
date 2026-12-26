const labels = new Map(Object.entries({
  queued: '排队中', requeued: '已重排', in_progress: '执行中', running: '执行中',
  failed: '失败', completed: '已完成', cancelled: '已取消', blocked: '受阻',
  paused: '已暂停', timeout: '超时', unknown: '未知', unconfirmed: '记录缺失', success: '成功',
}));
const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit',
  minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function escape(value) {
  return String(value ?? '未知').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function time(value) {
  return value && Number.isFinite(Date.parse(value)) ? clock.format(new Date(value)) : '未知';
}

function duration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '未知';
  if (ms < 1000) return ms + ' 毫秒';
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒';
}

function ownerName(owner) {
  return owner ? escape(owner.dept) + ' · ' + escape(owner.agent) : '归属未知';
}

function executionRole(task) {
  return `执行角色 ${escape(task.role)} · 执行器 ${escape(task.executor_kind)}`;
}

function instance(run, index) {
  const count = run.dispatch_count ? `派发 ${run.dispatch_count} 次` : '无派发记录';
  const state = run.requeued ? '已重排' : labels.get(run.status) ?? '未知';
  const attempts = run.attempts.map(a =>
    `<li>启动 ${time(a.started_at)} · ${escape(a.machine)} · ${labels.get(a.status) ?? '未知'} · ${duration(a.execution_ms)}</li>`);
  const events = run.dispatches.map(d => `<li>${escape(d.source)} 派发于 ${time(d.at)}</li>`);
  return `<details ${index === 0 ? 'open' : ''}>
    <summary><b>${state}</b> &ensp; 计划 ${time(run.slot)} &ensp; ${count} &ensp; 排队 ${duration(run.queue_ms)} &ensp; 执行 ${duration(run.execution_ms)}</summary>
    <div>任务 <code>${escape(run.id)}</code><br>
    ${ownerName(run.owner)}（${run.owner_source === 'snapshot' ? '建单快照' : run.owner ? '按当前归属' : '无归属记录'}）
    · ${executionRole(run)}
    <ul>${events.join('') || '<li>无派发记录</li>'}${attempts.join('') || '<li>无执行记录</li>'}</ul></div></details>`;
}

function groupSummary(group, plans) {
  const registration = plans.get(group.plan_ids[0]).ownership;
  const identity = group.owner ? `<p>计划主管标识 <code>${escape(group.agent_id)}</code>
    · 决策 <code>${escape(registration.decision)}</code>
    · 登记部门 ${escape(registration.department_name)} · 部门 ID <code>${escape(registration.department_id)}</code>
    · Area ID <code>${escape(registration.area_id)}</code></p>` : '';
  const gaps = group.gaps.map(({ reason, plan_ids }) => {
    const links = plan_ids.map(id => `<a href="#plan-${escape(id)}">${escape(plans.get(id).title)} · ${escape(id.slice(0, 8))}</a>`);
    return `<li>${escape(reason)}（${plan_ids.length} 条计划）<br>${links.join('')}</li>`;
  });
  return `${identity}${gaps.length ? `<ul class="pending">${gaps.join('')}</ul>` : '<p>主管登记和工作流关联已核实</p>'}`;
}

function planCard(plan) {
  const latest = plan.latest_dispatch;
  return `<article id="plan-${escape(plan.id)}">
    <h3>${escape(plan.title)}</h3>
    <p>计划 ID <code>${escape(plan.id)}</code></p>
    <p>${latest ? `最近派发 ${time(latest.at)} · ${executionRole(latest)}
      · 排队 ${duration(latest.queue_ms)} · 执行 ${duration(latest.execution_ms)}
      · 任务 <code>${escape(latest.task_id)}</code>` : '近期无派发记录'}</p>
    ${workflowIdentity(plan)}
    <p>下次 ${time(plan.next_run_at)} &ensp; 计划 <code>${escape(plan.cron_expression)}</code></p>
    ${plan.runs.map(instance).join('') || '<p>没有近期任务</p>'}
  </article>`;
}

function workflowIdentity({ workflow_key, workflow_id, organization }) {
  const area = organization?.effective_area;
  const source = organization?.source === 'inherited' ? '继承自价值流' : '能力直属';
  return `<p>工作流 ${escape(workflow_key)} · ID <code>${escape(workflow_id)}</code></p>
    <p>工作流业务区域 · ${area ? `${escape(area.name)}（${source}）<code>${escape(area.id)}</code>` : '未知'}</p>`;
}

function workflowGroup(tasks) {
  const workflow = tasks[0];
  const rows = tasks.map(task => `<li>任务 <code>${escape(task.id)}</code> · ${executionRole(task)}</li>`);
  return `<details>
    <summary>${workflow.workflow_id ? escape(workflow.workflow_key) : '工作流未核实'}（${tasks.length} 条派单）</summary>
    <div>${workflowIdentity(workflow)}<ul>${rows.join('')}</ul></div></details>`;
}

export function renderRecurringBoard({ plans, owner_groups, workflow_dispatches: tasks }) {
  const byId = new Map(plans.map(plan => [plan.id, plan]));
  const workflows = Map.groupBy(tasks, task => task.workflow_id);
  const sections = owner_groups.map((group, i) => {
    const name = group.owner ? ownerName(group.owner) : '待认领';
    return {
      link: `<a href="#group-${i}">${name}（${group.plan_ids.length}）</a>`,
      body: `<section id="group-${i}"><h2>${name}</h2>${groupSummary(group, byId)}
        ${group.plan_ids.map(id => planCard(byId.get(id))).join('')}</section>`,
    };
  });
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>定时脚本看板与工作流归属</title><style>
    body{margin:0 auto;padding:24px 4%;max-width:1060px;background:#f3f6fa;color:#183044;font:16px/1.65 system-ui;overflow-wrap:anywhere}
    h1,h2,h3,p{margin:0 0 8px}h2{margin-top:30px;font-size:20px}h3{font-size:18px}
    p,div{color:#465c70;font-size:14px}a{display:inline-block;padding:6px 14px;margin:4px 8px 4px 0;border-radius:6px;background:#104d53;color:white}
    article{margin-bottom:16px;padding:18px;background:white;border:1px solid #d7e2ec;border-radius:12px}
    summary{cursor:pointer;padding:10px 0;border-top:1px solid #e4eaf0;font-variant-numeric:tabular-nums}
    summary:hover{background:#f0f7fa}div{padding:0 16px}ul{padding-left:18px;margin:6px 0 14px}
    .pending{color:#8b4608}code{font-size:0.92em}
  </style></head><body><main><h1>定时脚本看板与工作流归属</h1>
  <p>${plans.length} 条现役计划 · 北京时间 · 每条显示最近 10 个任务，展开查看派发与运行记录</p>
  <p>排队计至首次派发，执行累计各次运行耗时。无记录时无法确认是否派发。</p>
  <nav>${sections.map(s => s.link).join('')}<a href="#workflows">工作流派单（${tasks.length}）</a><a href="/api/brain/recurring-tasks/recent">查看数据</a></nav>
  ${sections.map(s => s.body).join('')}
  <section id="workflows"><h2>工作流派单 · ${tasks.filter(t => !t.owner).length} 条待认领</h2>
  <p>展开查看工作流业务区域和执行角色。主管需按任务 ID 单独登记，共用工作流的任务不会自动继承主管。</p>
  <article>${Array.from(workflows.values(), workflowGroup).join('') || '暂无工作流派单'}</article></section>
  </main></body></html>`;
}
