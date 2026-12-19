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
    .mockResolvedValueOnce(cleanupStatus === 200 ? Response.json({ id: SESSION, object: 'agent.session.deleted', deleted: true }) : new Response(null, { status: cleanupStatus }));
}

describe('runOpenAIAgentWithSkill', () => {
  const skill = { name: 'example-skill', files: [
    { path: 'SKILL.md', content: '技能说明' },
    { path: 'references/guide.md', content: '依赖内容' },
  ] };

  it('在禁网托管环境中加载技能文件并返回完成回执', async () => {
    const fetchImpl = mockRequest(stream([created, turn, part('技能结果'), done]));
    await expect(runOpenAIAgentWithSkill({ ...OPTS, fetchImpl }, skill)).resolves.toEqual({
      text: '技能结果', sessionId: SESSION, cleanupStatus: 'deleted',
    });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({
      agent: { model: OPTS.model }, input: OPTS.prompt, stream: true,
      environment: {
        type: 'openai_hosted', container_size: 'small', network: { access: 'disabled' },
        capability_directories: ['/workspace/capabilities'],
        files: skill.files.map(file => ({
          type: 'inline', path: `/workspace/capabilities/example-skill/${file.path}`,
          data: Buffer.from(file.content).toString('base64'),
        })),
      },
    });
    expect(fetchImpl).toHaveBeenNthCalledWith(2, URL + '/' + SESSION, expect.objectContaining({ method: 'DELETE' }));
  });

});
