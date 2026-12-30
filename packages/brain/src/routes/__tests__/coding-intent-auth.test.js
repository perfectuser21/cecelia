import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTask } from '../../actions.js';
import router from '../actions.js';
import { handleCodingChat } from '../coding-intent-auth.js';

vi.mock('../../db.js', () => ({ default: { query: vi.fn(async () => ({ rows: [] })) } }));
vi.mock('../../work-routing-store.js', () => ({
  loadRepositoryFacts: vi.fn(async () => [
    { repo: 'zenithjoy-toonflow', aliases: ['toonflow'], path: '' },
    { repo: 'cecelia', aliases: ['perfectuser21/cecelia'], path: '' },
  ]),
}));
vi.mock('../../actions.js', async (importOriginal) => ({
  ...await importOriginal(),
  createTask: vi.fn(),
}));

const endpoints = ['/intent/create', '/intent/execute', '/intent-to-tasks'];
const input = '请修复 Toonflow 的贡献指南。';
const fixtureCredential = 'coding-intent-http-fixture';
const app = express();
app.use(express.json());
app.use('/api/brain', router);
const post = (path, body = { input }) => request(app).post('/api/brain' + path).send(body);

describe('自然语言编码任务 HTTP 鉴权', () => {
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', fixtureCredential);
    createTask.mockReset();
    const tasks = new Map();
    createTask.mockImplementation(async (task) => {
      if (!tasks.has(task.source_id)) tasks.set(task.source_id, { ...task, id: 'task-' + (tasks.size + 1) });
      return { task: tasks.get(task.source_id) };
    });
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each(endpoints)('%s 拒绝缺少或错误凭据的真实 HTTP 请求', async (path) => {
    for (const response of [await post(path), await post(path).set('X-Internal-Token', 'wrong-fixture')]) {
      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe('UNAUTHORIZED');
    }
    expect(createTask).not.toHaveBeenCalled();
  });

  it('服务凭据验证通过后跨入口复用同一原单', async () => {
    const [created, executed, legacy] = await Promise.all([
      post(endpoints[0]).set('Authorization', 'Bearer ' + fixtureCredential),
      post(endpoints[1]).set('X-Internal-Token', fixtureCredential),
      post(endpoints[2]).set('X-Internal-Token', fixtureCredential),
    ]);
    for (const response of [created, executed, legacy]) expect(response.status).toBe(200);
    const [task] = created.body.created.tasks;
    expect(task).toMatchObject({ task_type: 'codex_dev', mutation_intent: 'write', description: input });
    expect(executed.body.executed.result.tasks[0].id).toBe(task.id);
    expect(legacy.body.tasksCreated[0].id).toBe(task.id);
    expect(new Set(createTask.mock.calls.map(([value]) => value.source_id)).size).toBe(1);
  });

  it.each([
    '只查原因', '不要执行', '先调查', '先给我看，不要直接修改', '先给我看', '不要直接修改', '先调查一下',
    '只看不改', '只要分析', '先调查下', '先调查问题',
  ])(
    '已鉴权的写入口和聊天均遵守「%s」', async (limit) => {
      const prompt = '在仓库 perfectuser21/cecelia 修复 DEFINITION.md ' + limit;
      for (const path of endpoints) {
        const response = await post(path, { input: prompt, options: { mapScope: ['F1'] } })
          .set('X-Internal-Token', fixtureCredential);
        expect(response.status).toBe(200);
        expect(response.body.codingIntake.status).toBe('read_only');
        expect(response.body.codingIntake.missingContext).toContain('write_authorization');
      }
      const chat = await handleCodingChat({ headers: { 'x-internal-token': fixtureCredential } }, input + limit);
      expect(chat.codingIntake.status).toBe('read_only');
      expect(createTask).not.toHaveBeenCalled();
    },
  );

  it.each(['', '先调查再修复', '先调查，再修复', '先调查问题再修复'])('明确授权修复并提供范围时允许派发 %s', async (suffix) => {
    const prompt = '在仓库 perfectuser21/cecelia 修复 DEFINITION.md ' + suffix;
    const response = await post('/intent/execute', { input: prompt.trim(), options: { mapScope: ['F1'] } })
      .set('X-Internal-Token', fixtureCredential);
    expect(response.body.codingIntake.status).toBe('accepted');
    expect(createTask.mock.calls[0][0]).toMatchObject({ task_type: 'codex_dev', mutation_intent: 'write' });
  });

  it('预览、只读、缺少仓库和普通问题继续响应，无任务写入', async () => {
    const preview = await post('/intent/execute', { input, dry_run: true });
    expect(preview.status).toBe(200);
    expect(preview.body.executed).toBeNull();
    for (const path of endpoints) {
      for (const prompt of ['请分析 Toonflow 的贡献指南。', '请修复登录页面的 bug。']) {
        const response = await post(path, { input: prompt });
        expect(response.status).toBe(200);
        expect(response.body.codingIntake.status).toBe('read_only');
      }
    }
    const ordinary = await post('/intent/execute', { input: '今天天气如何？' });
    expect(ordinary.status).toBe(200);
    expect(createTask).not.toHaveBeenCalled();
  });

  it('三个编码 HTTP 写入口的认证失败消耗同一写入预算', async () => {
    const requests = [];
    for (const endpoint of endpoints) requests.push(await post(endpoint));
    const remaining = requests.map(response => {
      expect(response.status).toBe(401);
      const header = response.headers.ratelimit;
      expect(header).toMatch(/(?:^|,\s*)limit=300(?:,|$)/u);
      return Number(/(?:^|,\s*)remaining=(\d+)/u.exec(header)[1]);
    });
    expect(remaining).toEqual([remaining[0], remaining[0] - 1, remaining[0] - 2]);
    expect(createTask).not.toHaveBeenCalled();
  });

  it('生产没有配置服务凭据时即使是同机请求也关闭写入', async () => {
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', '');
    const response = await post('/intent/execute');
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('INTERNAL_AUTH_NOT_CONFIGURED');
    expect(createTask).not.toHaveBeenCalled();
  });
});
