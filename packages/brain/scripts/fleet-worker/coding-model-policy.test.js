import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('./coding-model-policy.cjs', import.meta.url));
const run = (input, model = 'gpt-6.1-terra', effort = 'medium') => spawnSync(process.execPath, [script], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, CODEX_MODEL: model, CODEX_REASONING_EFFORT: effort } }).stdout;
const event = (tool_input, tool_name = 'collaborationspawn_agent') => ({ hook_event_name: 'PreToolUse', tool_name, tool_input });

describe('受管子代理模型策略', () => {
  it('允许明确的 Terra medium', () => {
    expect(run(event({ model: 'gpt-6.1-terra', reasoning_effort: 'medium' }))).toBe('');
  });
  it.each([{}, { model: 'gpt-6.1-terra' }, { model: 'gpt-6.1-terra', reasoning_effort: 'high' },
    { model: 'gpt-6.1-sol', reasoning_effort: 'medium' }, null])('拒绝未授权选择 %j', args => {
    expect(JSON.parse(run(event(args))).hookSpecificOutput.permissionDecision).toBe('deny');
  });
});

it.each(['gpt-6.1-sol','gpt-6.2-sol'])('仅允许本轮绑定的 %s 及指定档位',model=>{
  for (const effort of ['medium','high','xhigh']) {
    expect(run(event({model,reasoning_effort:effort}),model,effort)).toBe('');
    expect(JSON.parse(run(event({model:'gpt-6.1-terra',reasoning_effort:effort}),model,effort)).hookSpecificOutput.permissionDecision).toBe('deny');
  }
});
it.each([['gpt-6-astra','high'],['gpt-6.2-sol','max'],['','medium']])('拒绝异常环境 %s %s',(model,effort)=>{
  expect(JSON.parse(run(event({model,reasoning_effort:effort}),model,effort)).hookSpecificOutput.permissionDecision).toBe('deny');
});
