const outcomes = new Map([
  ['delivered', '已交付'], ['fail', '失败'], ['failed', '失败'],
  ['blocked', '受阻'], ['completed', '完成'],
]);
const states = new Map([['completed', '已结束'], ['aborted', '中止']]);

function beijing(value) {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return '未知';
  return new Date(time + 8 * 3600000).toISOString().slice(0, 23).replace('T', ' ');
}

function sessionText(s) {
  const agent = s.activity_id === null ? '主 Agent' : s.activity_id || '未知步骤';
  const result = outcomes.get(s.outcome) ?? '未知';
  const state = states.get(s.status) ?? '未知';
  const duration = Number.isFinite(s.duration_ms) ? `${s.duration_ms / 1000} 秒` : '未知';
  const total = Number.isSafeInteger(s.tokens_in) && Number.isSafeInteger(s.tokens_out)
    ? s.tokens_in + s.tokens_out : '未知';
  return [
    `${agent} · 第 ${s.attempt ?? '未知'} 次 · ${result} · 会话${state} · ${s.model || '未知'}`,
    `${beijing(s.started_at)} → ${beijing(s.ended_at)} · 耗时 ${duration}`,
    `Token ${total}（输入 ${s.tokens_in ?? '未知'}，含缓存 ${s.cached_tokens ?? '未知'}，输出 ${s.tokens_out ?? '未知'}）`,
  ].join('\n');
}

// 只投影本次运行的可见指标，保留所有尝试，绝不复制会话原文。
export function taskRunSessionBlocks(sessions) {
  if (!Array.isArray(sessions) || !sessions.length) return [];
  const details = sessions.filter(s => s && typeof s === 'object').map(sessionText);
  if (!details.length) return [];
  const text = ['Agent 执行明细（北京时间）', ...details].join('\n\n');
  const parts = text.match(/[\s\S]{1,950}/gu);
  const blocks = [];
  for (let i = 0; i < parts.length; i += 100) {
    const rich_text = parts.slice(i, i + 100).map(content => ({ type: 'text', text: { content } }));
    blocks.push({ object: 'block', type: 'paragraph', paragraph: { rich_text } });
  }
  return blocks;
}
