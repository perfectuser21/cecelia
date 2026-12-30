#!/usr/bin/env node
'use strict';

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  let allowed = false;
  try {
    const event = JSON.parse(input);
    const args = event.tool_input;
    allowed = event.hook_event_name === 'PreToolUse'
      && ['Agent', 'spawn_agent', 'collaborationspawn_agent'].includes(event.tool_name)
      && args && typeof args === 'object' && !Array.isArray(args)
      && ['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6-astra'].includes(process.env.CODEX_MODEL)
      && ['', 'fast'].includes(process.env.POTETO_SERVICE_TIER ?? '')
      && !Object.keys(args).some(key => /^(service[_-]?tier|speed|fast|ultrafast|tier|priority)$/i.test(key))
      && args.model === process.env.CODEX_MODEL
      && ['medium', 'high', 'xhigh'].includes(process.env.CODEX_REASONING_EFFORT)
      && args.reasoning_effort === process.env.CODEX_REASONING_EFFORT;
  } catch {}
  if (!allowed) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: '子代理必须显式使用本次授权的模型与推理强度，速度仅由宿主绑定。',
    } }));
  }
});
