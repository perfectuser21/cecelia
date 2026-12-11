import { describe, expect, it, vi } from 'vitest';
import { runOpenAIAgentWithSkill } from './openai-agents-client.js';

const URL = 'https://api.openai.com/v1/agents/sessions';
const SESSION = 'sess_test';
const TURN = 'turn_root';
const OPTS = { apiKey: 'test-only', model: 'gpt-6-astra', prompt: '只回复校验词', timeoutMs: 2_000 };

function event(type, payload = {}) {
  return { type, session_id: SESSION, ...payload };
}

const created = { type: 'agent.session.created', session: { id: SESSION } };
const turn = event('agent.session.turn.created', { turn: { id: TURN, subagent_id: null } });
const done = event('agent.session.turn.completed', {
  turn: { id: TURN, subagent_id: null, status: 'completed' },
});

function part(text, { outputIndex = 0, contentIndex = 0 } = {}) {
  return event('agent.session.turn.output_text.done', {
    turn_id: TURN,
    item_id: `msg_${outputIndex}`,
    output_index: outputIndex,
    content_index: contentIndex,
    text,
  });
}

function stream(events, delimiter = '\n\n', chunkSize = 11) {
  const bytes = new TextEncoder().encode(events.map(item => 'data: ' + JSON.stringify(item) + delimiter).join(''));
  return new Response(new ReadableStream({
    start(controller) {
      for (let index = 0; index < bytes.length; index += chunkSize) {
        controller.enqueue(bytes.subarray(index, index + chunkSize));
      }
      controller.close();
    },
  }), { status: 201, headers: { 'Content-Type': 'text/event-stream' } });
}

function mockRequest(response, cleanupStatus = 200) {
  return vi.fn().mockResolvedValueOnce(response)
    .mockResolvedValueOnce(new Response(null, { status: cleanupStatus }));
}

describe('runOpenAIAgentWithSkill', () => {
  const skill = { name: 'example-skill', files: [
    { path: 'SKILL.md', content: '技能说明' },
    { path: 'references/guide.md', content: '依赖内容' },
  ] };

  it.each([
    ['技能名穿越', { ...skill, name: '../escape' }],
    ['绝对路径', { ...skill, files: [{ path: '/SKILL.md', content: '' }] }],
    ['目录穿越', { ...skill, files: [...skill.files, { path: 'references/../secret', content: '' }] }],
    ['反斜杠', { ...skill, files: [...skill.files, { path: 'references\\secret', content: '' }] }],
    ['重复文件', { ...skill, files: [...skill.files, skill.files[0]] }],
    ['文件和目录冲突', { ...skill, files: [...skill.files, { path: 'references', content: '' }] }],
    ['缺少入口', { ...skill, files: [skill.files[1]] }],
    ['过多文件', { ...skill, files: Array.from({ length: 101 }, (_, i) => ({ path: `${i}`, content: '' })) }],
    ['内容超限', { ...skill, files: [{ path: 'SKILL.md', content: '中'.repeat(700_000) }] }],
    ['额外环境参数', { ...skill, environment: { network: 'enabled' } }],
    ['额外文件参数', { ...skill, files: [{ ...skill.files[0], source: '/etc/passwd' }] }],
  ])('拒绝%s且不发起请求', (_, invalidSkill) => {
    const fetchImpl = vi.fn();
    expect(() => runOpenAIAgentWithSkill({ ...OPTS, fetchImpl }, invalidSkill)).toThrow(TypeError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

});
