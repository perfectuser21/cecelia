import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pool from '../../db.js';
import router from '../../routes/actions.js';
import { detectAndExecuteAction } from '../../chat-action-dispatcher.js';
import { verifyDebt02Scratch } from '../helpers/debt-02-scratch.js';

vi.mock('../../github-credentials.js', () => ({ resolveGitHubToken: async () => 'isolated-fixture' }));

const repo = 'perfectuser21/zenithjoy-toonflow';
const sha = 'd'.repeat(40);
const app = express();
app.use(express.json());
app.use('/api/brain', router);
const post = (route, body) => request(app).post('/api/brain/intent/' + route).send(body);
const originalQuery = pool.query;
const originalConnect = pool.connect;
let client, projectId;

beforeAll(async () => {
  await verifyDebt02Scratch(pool);
  client = await pool.connect();
  await client.query('BEGIN');
  await client.query(`INSERT INTO map_scope_repositories(scope_key,repo,adapter_key,adapter_config)
    VALUES('zenithjoy-toonflow','zenithjoy-toonflow','canvas-batch-source-v1',$1)
    ON CONFLICT (scope_key,repo) DO UPDATE SET adapter_config=EXCLUDED.adapter_config`, [
    { source_repo: repo, aliases: [repo] },
  ]);
  projectId = (await client.query(
    'INSERT INTO projects (name, repo_path) VALUES ($1,$2) RETURNING id',
    ['Toonflow', 'https://github.com/' + repo],
  )).rows[0].id;
  const transaction = {
    query: (sql, args) => client.query(sql === 'BEGIN' ? 'SAVEPOINT intent_api'
      : sql === 'COMMIT' ? 'RELEASE SAVEPOINT intent_api'
        : sql === 'ROLLBACK' ? 'ROLLBACK TO SAVEPOINT intent_api' : sql, args),
    release: () => {},
  };
  pool.query = transaction.query;
  pool.connect = async () => transaction;
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    expect(String(url)).toBe('https://api.github.com/repos/' + repo + '/git/ref/heads/master');
    return Response.json({ ref: 'refs/heads/master', object: { type: 'commit', sha } });
  }));
});

afterAll(async () => {
  vi.unstubAllGlobals();
  pool.query = originalQuery;
  pool.connect = originalConnect;
  if (client) {
    await client.query('ROLLBACK');
    client.release();
  }
});

const counts = async () => (await client.query(`SELECT
  (SELECT count(*)::int FROM projects) AS projects,
  (SELECT count(*)::int FROM tasks) AS tasks`)).rows[0];

describe('现役自然语言编码入口', () => {
  it('execute、create、intent-to-tasks 与聊天复用明确的同一原任务，不生成项目或虚构任务模板', async () => {
    const input = '我想让 Toonflow 的贡献指南更容易找到本地开发入口。';
    const before = await counts();
    const first = await post('execute', { input });
    expect(first.status).toBe(200);
    const accepted = first.body.executed?.result?.tasks;
    expect(accepted).toHaveLength(1);
    const [task] = accepted;
    expect(task).toMatchObject({ project_id: projectId, description: input, task_type: 'codex_dev',
      prd_content: null, payload: { base_repo: repo, base_ref: 'refs/heads/master', base_sha: sha,
        map_scope: ['toonflow_managed_coding'], work_kind: 'coding_mutation' } });
    expect(first.body.parsed).toMatchObject({ originalInput: input, prdDraft: null });
    expect((await post('create', { input })).body.created.tasks.map(({ id }) => id)).toEqual([task.id]);
    const alternate = await request(app).post('/api/brain/intent-to-tasks').send({ input });
    expect(alternate.body.tasksCreated.map(({ id }) => id)).toEqual([task.id]);
    expect(await detectAndExecuteAction(input, { intent: 'CREATE_PROJECT', confidence: 0.9 })).toContain(input);
    expect(await counts()).toEqual({ projects: before.projects, tasks: before.tasks + 1 });
    expect((await client.query(
      'SELECT pipeline, repo, evidence FROM work_routing_receipts WHERE task_id=$1', [task.id],
    )).rows).toEqual([expect.objectContaining({ pipeline: 'agent_development', repo: 'zenithjoy-toonflow',
      evidence: expect.objectContaining({ base_sha: sha }) })]);
  });

  it.each([
    'perfectuser21/zenithjoy-toonflow',
    'https://github.com/perfectuser21/zenithjoy-toonflow/blob/master/CONTRIBUTING.md',
    'git@github.com:perfectuser21/zenithjoy-toonflow.git',
  ])('从完整仓库引用识别同一受管仓库（%s）', async reference => {
    const input = '请更新 ' + reference + ' 的贡献指南。';
    const response = await post('execute', { input });
    expect(response.body.codingIntake).toMatchObject({ status: 'accepted', repo, originalInput: input });
    expect(response.body.executed?.result?.tasks).toEqual([expect.objectContaining({
      task_type: 'codex_dev', payload: expect.objectContaining({ base_repo: repo }),
    })]);
  });

  it('仓库身份不明、冲突或仅请求分析时保持只读并给出上下文缺口', async () => {
    const before = await counts();
    for (const body of [
      { input: '请修复登录页面的 bug。', expected: 'repo' },
      { input: '请修复 someone/Toonflow 的贡献指南。', expected: 'repo' },
      { input: '请更新 /Users/dev/perfectuser21/zenithjoy-toonflow 的贡献指南。', expected: 'repo' },
      { input: '请更新 Toonflow 的贡献指南，并参考 https://github.com/other/reference 的 README。', expected: 'repo' },
      { input: '修改 Toonflow 的贡献指南。', options: { repoHint: 'cecelia' }, expected: 'repo' },
      { input: '请修复 Cecelia 的任务调度 bug。', expected: 'map_scope' },
      { input: '我想做一个用于浏览任务的小网站。', expected: 'repo' },
      { input: '不要修改 Toonflow 的贡献指南。', expected: 'write_authorization' },
      { input: '我想让 Toonflow 更好。', expected: 'change_target' },
      { input: '先分析 Toonflow 的本地开发入口，别修改。', expected: 'write_authorization' },
    ]) {
      for (const endpoint of ['execute', 'create']) {
        const response = await post(endpoint, body);
        expect(response.status).toBe(200);
        expect(response.body.codingIntake, endpoint + ' ' + body.input).toMatchObject({
          status: 'read_only', originalInput: body.input, missingContext: expect.arrayContaining([body.expected]),
        });
      }
    }
    expect(await counts()).toEqual(before);
  });

  it.each([
    '给 Toonflow 贡献指南提几条改进建议，只给建议。',
    '为 Toonflow 贡献指南提几条改进建议。',
    '我想给 Toonflow 贡献指南提几个如何添加入口链接的建议。',
    'Please update the Toonflow README wording in this answer only.',
    'Please update the Toonflow README wording, just suggestions.',
  ])('限制为建议或答复的请求不会委派开发（%s）', async input => {
    const before = await counts();
    for (const endpoint of ['execute', 'create']) {
      const response = await post(endpoint, { input });
      expect(response.status).toBe(200);
      expect(response.body.codingIntake).toMatchObject({
        status: 'read_only', originalInput: input, missingContext: ['write_authorization'],
      });
    }
    const alternate = await request(app).post('/api/brain/intent-to-tasks').send({ input });
    expect(alternate.body).toMatchObject({
      codingIntake: { status: 'read_only', missingContext: ['write_authorization'] }, tasksCreated: [],
    });
    expect(await detectAndExecuteAction(input, { intent: 'CREATE_PROJECT', confidence: 0.9 })).toContain('只读分析');
    expect(await counts()).toEqual(before);
  });

  it('给指定页面添加功能的明确命令继续交给开发入口', async () => {
    const input = '给 Toonflow 登录页面添加忘记密码功能。';
    const response = await post('execute', { input });
    expect(response.status).toBe(200);
    expect(response.body.executed?.result?.tasks).toEqual([expect.objectContaining({
      task_type: 'codex_dev', description: input,
    })]);
  });

  it('dry-run 与只读业务入口不写任务或项目，真实仓库路径不从意图文本拼装', async () => {
    const before = await counts();
    const input = '请修复 Toonflow 的贡献指南。';
    const preview = await post('execute', { input, dry_run: true });
    expect(preview.body).toMatchObject({ executed: null, parsed: { originalInput: input, prdDraft: null } });
    const status = await post('execute', { input: '查看 Toonflow 的任务状态。' });
    expect(status.body.executed).toMatchObject({ handler: 'queryStatus' });
    expect(await counts()).toEqual(before);
  });
});
