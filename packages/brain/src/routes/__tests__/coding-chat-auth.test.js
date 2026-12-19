import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTask } from '../../actions.js';
import { handleChat, handleChatStream } from '../../orchestrator-chat.js';
import router from '../brain-meta.js';

vi.mock('../../db.js', () => ({ default: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock('../../work-routing-store.js', () => ({
  loadRepositoryFacts: vi.fn(async () => [{ repo: 'zenithjoy-toonflow', aliases: ['toonflow'], path: '' }]),
}));
vi.mock('../../actions.js', async (importOriginal) => ({ ...await importOriginal(), createTask: vi.fn() }));
vi.mock('../../orchestrator-chat.js', () => ({ handleChat: vi.fn(), handleChatStream: vi.fn() }));

const path = '/api/brain/orchestrator/chat';
const message = '请修复 Toonflow 的贡献指南。';
const credential = 'coding-chat-http-fixture';
const app = express();
app.use(express.json());
app.use('/api/brain', router);
const post = (suffix, body = { message }) => request(app).post(path + suffix).send(body);
const event = (response) => JSON.parse(response.text.split('\n')[0].slice('data: '.length));

describe('现役非流式与流式对话的编码任务入口', () => {
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', credential);
    vi.clearAllMocks();
    createTask.mockImplementation(async (task) => ({ task: { ...task, id: task.source_id } }));
    handleChat.mockResolvedValue({ reply: '普通对话', intent: 'GENERAL' });
    handleChatStream.mockImplementation(async (_message, _context, _messages, chunk) => {
      chunk('普通流式对话', false);
      chunk('', true);
    });
  });

  afterEach(() => vi.unstubAllEnvs());

  it('缺少权限时只读响应，即使请求正文声明 owner 或附带图片', async () => {
    const body = { message, image_base64: 'dGVzdA==', context: { user_id: 'owner', relationship: 'owner' } };
    const reply = await post('', body).expect(200);
    expect(reply.body.codingIntake).toMatchObject({ status: 'read_only', missingContext: ['caller_authorization'] });
    const stream = await post('/stream', body).set('X-Internal-Token', 'invalid-fixture').expect(200);
    expect(event(stream).codingIntake).toMatchObject({ status: 'read_only', missingContext: ['caller_authorization'] });
    expect(stream.text).toContain('data: [DONE]');
    expect(createTask).not.toHaveBeenCalled();
    expect(handleChat).not.toHaveBeenCalled();
    expect(handleChatStream).not.toHaveBeenCalled();
  });

  it('服务调用经两种聊天入口同单写入，并使用原文', async () => {
    const normal = await post('').set('Authorization', 'Bearer ' + credential).expect(200);
    const stream = await post('/stream').set('X-Internal-Token', credential).expect(200);
    expect(normal.body.codingIntake.status).toBe('accepted');
    expect(event(stream).task_id).toBe(normal.body.task_id);
    expect(createTask).toHaveBeenCalledTimes(2);
    expect(createTask.mock.calls[0][0]).toMatchObject({ description: message, mutation_intent: 'write' });
    expect(handleChat).not.toHaveBeenCalled();
    expect(handleChatStream).not.toHaveBeenCalled();
  });

  it('普通对话、流式文本及图片仍由原聊天处理器响应', async () => {
    expect((await post('', { message: '你好' }).expect(200)).body.reply).toBe('普通对话');
    expect(event(await post('/stream', { message: '你好' }).expect(200)).delta).toBe('普通流式对话');
    expect(event(await post('/stream', { message: '识别这张图', image_base64: 'dGVzdA==' }).expect(200)).delta).toBe('普通对话');
    expect(createTask).not.toHaveBeenCalled();
  });
});
