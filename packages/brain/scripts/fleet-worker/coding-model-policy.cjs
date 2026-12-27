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
      && args.model === 'gpt-6.1-terra'
      && ['medium', 'high', 'xhigh'].includes(process.env.CODEX_REASONING_EFFORT)
      && args.reasoning_effort === process.env.CODEX_REASONING_EFFORT;
  } catch {}
  if (!allowed) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: '子代理必须显式使用 gpt-6.1-terra 和本次有效推理强度。',
    } }));
  }
});
