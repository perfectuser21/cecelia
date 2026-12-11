import { describe, expect, it, vi } from 'vitest';
import { runOpenAIAgent, runOpenAIAgentWithSkill } from './openai-agents-client.js';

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

  it('超时后仍使用独立信号清理会话', async () => {
    const fetchImpl = vi.fn().mockImplementationOnce(async (_url, { signal }) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(created) + '\n\n'));
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      },
    }))).mockImplementationOnce(async (_url, { signal }) => {
      expect(signal.aborted).toBe(false);
      return new Response(null, { status: 200 });
    });
    const hold = setTimeout(() => {}, 250);
    try {
      await expect(runOpenAIAgentWithSkill({ ...OPTS, timeoutMs: 30, fetchImpl }, skill)).rejects.toMatchObject({
        code: 'AGENTS_TIMEOUT', sessionId: SESSION, cleanupStatus: 'deleted',
      });
    } finally {
      clearTimeout(hold);
    }
  });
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

describe('runOpenAIAgent', () => {
  it('读取分块 UTF-8 及 CRLF，按顺序返回最终根回合文本并清理会话', async () => {
    const fetchImpl = mockRequest(stream([
      created, turn,
      part('中间消息'),
      part('答复', { outputIndex: 1, contentIndex: 1 }),
      part('最终', { outputIndex: 1 }),
      event('agent.session.turn.completed', { turn: { id: 'turn_other', subagent_id: 'subagent_1', status: 'completed' } }),
      done,
    ], '\r\n\r\n', 1));
    await expect(runOpenAIAgent({ ...OPTS, fetchImpl })).resolves.toEqual({
      text: '最终答复', sessionId: SESSION, cleanupStatus: 'deleted',
    });

    const [createUrl, request] = fetchImpl.mock.calls[0];
    expect(createUrl).toBe(URL);
    expect(request.method).toBe('POST');
    expect(request.headers.Authorization).toBe('Bearer test-only');
    expect(request.headers['OpenAI-Beta']).toBe('agents=v1');
    expect(JSON.parse(request.body)).toEqual({
      agent: { model: OPTS.model }, environment: { type: 'none' }, input: OPTS.prompt, stream: true,
    });
    expect(fetchImpl).toHaveBeenNthCalledWith(2, URL + '/' + SESSION, expect.objectContaining({
      method: 'DELETE', redirect: 'error',
    }));
  });

  it.each([
    ['提前断流', [created, turn, part('片段')], 'AGENTS_INVALID_RESPONSE'],
    ['完成事件缺文本', [created, turn, done], 'AGENTS_INVALID_RESPONSE'],
    ['收到工具请求', [created, turn, event('agent.session.requires_action')], 'AGENTS_ACTION_REQUIRED'],
    ['根回合失败', [created, turn, event('agent.session.turn.failed', {
      turn: { id: TURN, subagent_id: null, error: { message: '敏感上游消息' } },
    })], 'AGENTS_TURN_FAILED'],
    ['回复过大', [created, turn, part('a'.repeat(64 * 1024 + 1)), done], 'AGENTS_INVALID_RESPONSE'],
  ])('%s不会报成功，并尽力清理', async (_, events, code) => {
    const fetchImpl = mockRequest(stream(events, '\n\n', 1024));
    await expect(runOpenAIAgent({ ...OPTS, fetchImpl })).rejects.toMatchObject({
      code, status: 502, sessionId: SESSION, cleanupStatus: 'deleted',
    });
    expect(fetchImpl).toHaveBeenNthCalledWith(2, URL + '/' + SESSION, expect.objectContaining({ method: 'DELETE' }));
  });

  it('拒绝未经本次新建事件绑定的会话，不删除任意会话', async () => {
    const fetchImpl = mockRequest(stream([turn, part('伪回执'), done]));
    await expect(runOpenAIAgent({ ...OPTS, fetchImpl })).rejects.toMatchObject({
      code: 'AGENTS_INVALID_RESPONSE', cleanupStatus: 'unconfirmed',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([[401, 502, 'AGENTS_UPSTREAM_AUTH'], [429, 429, 'AGENTS_UPSTREAM_RATE_LIMIT'], [500, 502, 'AGENTS_UPSTREAM_ERROR']])(
    '映射上游 HTTP %i，不透传原始响应',
    async (upstream, status, code) => {
      const fetchImpl = vi.fn().mockResolvedValue(new Response('上游原始响应', { status: upstream }));
      const rejection = runOpenAIAgent({ ...OPTS, fetchImpl });
      await expect(rejection).rejects.toMatchObject({ status, code });
      await expect(rejection).rejects.not.toThrow('上游原始响应');
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it('记录超时，并用独立的有效信号清理会话', async () => {
    const fetchImpl = vi.fn().mockImplementationOnce(async (_url, { signal }) => {
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: ' + JSON.stringify(created) + '\n\n'));
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        },
      }), { status: 201 });
    }).mockImplementationOnce(async (_url, { signal }) => {
      expect(signal.aborted).toBe(false);
      return new Response(null, { status: 200 });
    });

    // Node's AbortSignal timeout is unref'd; retain a bounded active handle for the fixture.
    const hold = setTimeout(() => {}, 250);
    try {
      await expect(runOpenAIAgent({ ...OPTS, timeoutMs: 30, fetchImpl })).rejects.toMatchObject({
        code: 'AGENTS_TIMEOUT', status: 504, sessionId: SESSION, cleanupStatus: 'deleted',
      });
    } finally {
      clearTimeout(hold);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('已完成回合的清理失败作为单独状态返回', async () => {
    const fetchImpl = mockRequest(stream([created, turn, part('完成'), done]), 503);
    await expect(runOpenAIAgent({ ...OPTS, fetchImpl })).resolves.toEqual({
      text: '完成', sessionId: SESSION, cleanupStatus: 'unconfirmed',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
