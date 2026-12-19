import { describe, expect, it, vi } from 'vitest';
import { runOpenAIAgentWithSkill } from './openai-agents-client.js';

const SESSION = 'sess_test';
const OPTS = { apiKey: 'test-only', model: 'gpt-6-astra', prompt: '只回复校验词', timeoutMs: 2_000 };

function event(type, payload = {}) {
  return { type, session_id: SESSION, ...payload };
}

const created = { type: 'agent.session.created', session: { id: SESSION } };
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

function mockRequest(response) {
  return vi.fn().mockResolvedValueOnce(response)
    .mockResolvedValueOnce(new Response(null, { status: 200 }))
    .mockResolvedValueOnce(Response.json({data:[{id:'turn_root',session_id:SESSION,subagent_id:null}],has_more:false}))
    .mockResolvedValueOnce(Response.json({id:'turn_root',session_id:SESSION,subagent_id:null,status:'cancelled'}))
    .mockResolvedValueOnce(Response.json({id:SESSION,object:'agent.session.deleted',deleted:true}));
}

describe('runOpenAIAgentWithSkill', () => {
  const skill = { name: 'example-skill', files: [
    { path: 'SKILL.md', content: '技能说明' },
    { path: 'references/guide.md', content: '依赖内容' },
  ] };

  it('环境连接失败不会报告成功，并清理会话', async () => {
    const fetchImpl = mockRequest(stream([created, event('agent.session.environment.failed')]));
    await expect(runOpenAIAgentWithSkill({ ...OPTS, fetchImpl }, skill)).rejects.toMatchObject({
      code: 'AGENTS_TURN_FAILED', sessionId: SESSION, cleanupStatus: 'deleted',
    });
  });

  it('连接错误不暴露上游信息', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('private connection detail'));
    await expect(runOpenAIAgentWithSkill({ ...OPTS, fetchImpl }, skill)).rejects.toMatchObject({
      code: 'AGENTS_UPSTREAM_ERROR', cleanupStatus: 'unconfirmed',
    });
  });

  it.each(['deleted', 'unconfirmed'])('超时后仍用独立信号清理会话，按确认结果报告 %s', async cleanupStatus => {
    const fetchImpl = vi.fn().mockImplementationOnce(async (_url, { signal }) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(created) + '\n\n'));
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      },
    }))).mockImplementationOnce(async (_url, { signal }) => {
      expect(signal.aborted).toBe(false);
      return new Response(null, { status: 200 });
    });
    if (cleanupStatus === 'deleted') fetchImpl.mockResolvedValueOnce(Response.json({data:[{id:'turn_root',session_id:SESSION,subagent_id:null}],has_more:false}))
      .mockResolvedValueOnce(Response.json({id:'turn_root',session_id:SESSION,subagent_id:null,status:'cancelled'}))
      .mockResolvedValueOnce(Response.json({id:SESSION,object:'agent.session.deleted',deleted:true}));
    const hold = setTimeout(() => {}, 250);
    try {
      await expect(runOpenAIAgentWithSkill({ ...OPTS, timeoutMs: 30, fetchImpl }, skill)).rejects.toMatchObject({
        code: 'AGENTS_TIMEOUT', sessionId: SESSION, cleanupStatus,
      });
    } finally {
      clearTimeout(hold);
    }
  });
});
