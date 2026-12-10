import { checkInvestigationIntake } from './coding-investigation-intake-cases.js';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pool from '../../db.js';
import router from '../../routes/actions.js';
import { detectAndExecuteAction } from '../../chat-action-dispatcher.js';
import { verifyRegisteredFileIntake } from '../helpers/registered-file-intake.js';
import { verifyDebt02Scratch } from '../helpers/debt-02-scratch.js';

vi.mock('../../github-credentials.js', () => ({ resolveGitHubToken: async () => 'isolated-fixture' }));

const repo = 'perfectuser21/zenithjoy-toonflow';
const sha = 'd'.repeat(40);
const workspaceRepo = 'zenithjoy-workspace';
const workspaceMapNode = 'intake_developer_documentation';
const workspaceRequest = name => `我想给 ${name} 的开发文档增加一个本地测试入口。`;
const explicitWorkspaceRequest = '在 GitHub 仓库 perfectuser21/zenithjoy-workspace 补充 P-Stack 候选交付说明。在根目录 AGENTS.md 的「P-Stack 候选交付」一节添加子标题「查看独立验收结果」。在标题下写一句说明，提醒读者把 PR 当前完整提交 SHA 和 Brain 原任务中独立签名的候选 SHA 对照。使用原有验收流程。';
const app = express();
app.use(express.json());
app.use('/api/brain', router);
const post = (route, body) => request(app).post('/api/brain/intent/' + route).send(body);
const originalQuery = pool.query;
const originalConnect = pool.connect;
let client, projectId, workspaceCheckout, workspaceRun;

beforeAll(async () => {
  await verifyDebt02Scratch(pool);
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', '');
  client = await pool.connect();
  await client.query('BEGIN');
  await client.query(`INSERT INTO map_scope_repositories(scope_key,repo,adapter_key,adapter_config)
    VALUES('zenithjoy-toonflow','zenithjoy-toonflow','canvas-batch-source-v1',$1)
    ON CONFLICT (scope_key,repo) DO UPDATE SET adapter_config=EXCLUDED.adapter_config`, [
    { source_repo: repo, aliases: [repo] },
  ]);
  await client.query(`INSERT INTO map_scope_repositories(scope_key,repo,adapter_key,adapter_config)
    VALUES($1,$1,'legacy-ledger-v1',$2)
    ON CONFLICT (scope_key,repo) DO UPDATE SET adapter_config=EXCLUDED.adapter_config`, [
    workspaceRepo, { source_repo: 'perfectuser21/' + workspaceRepo },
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
  vi.unstubAllEnvs();
  if (workspaceCheckout) await rm(workspaceCheckout, { recursive: true, force: true });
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

async function seedWorkspaceScope() {
  const decisionId = randomUUID();
  const manifestId = randomUUID();
  const runId = randomUUID();
  workspaceRun = runId;
  const digest = randomUUID().replaceAll('-', '').repeat(2);
  await client.query(`INSERT INTO decisions(id,category,topic,decision)
    VALUES($1,'testing','Workspace intake fixture','开发文档范围')`, [decisionId]);
  await client.query(`INSERT INTO map_manifest_versions(
    id,scope_key,version,source_decision_id,manifest,digest,status,activated_at
    ) VALUES($1,$2,1,$3,$4,$5,'active',NOW())`,
  [manifestId, workspaceRepo, decisionId, { schema_version: 1, scope_key: workspaceRepo }, digest]);
  await client.query(`INSERT INTO map_projection_runs(
    id,scope_key,manifest_version_id,manifest_digest,fact_revisions,
    projector_version,projection_digest,status,activated_at
    ) VALUES($1,$2,$3,$4,'{}','test-v1',$4,'active',NOW())`, [runId, workspaceRepo, manifestId, digest]);
  await client.query(`INSERT INTO map_projection_nodes(run_id,node_id,node_type,node_key,name)
    VALUES($1,$2,'capability',$3,'开发文档')`, [runId, randomUUID().replaceAll('-', '').repeat(2), workspaceMapNode]);
}

verifyRegisteredFileIntake({ getClient: () => client, post, counts, app });

describe('Workspace 自然语言编码入口', () => {
  it.each(['ZenithJoy Workspace', 'ZenithJoy', 'Workspace', 'zenithjoy-workspace'])(
    '保留原话与真实仓库 %s，缺少有效地图时维持只读', async alias => {
      const input = workspaceRequest(alias);
      const before = await counts();
      const preview = await post('execute', { input, dry_run: true });
      expect(preview.body).toMatchObject({
        parsed: { originalInput: input, intentType: 'coding_change', prdDraft: null, codingRequest: { write: true } },
        executed: null,
      });
      for (const route of ['execute', 'create']) {
        const response = await post(route, { input });
        expect(response.body.codingIntake).toMatchObject({
          status: 'read_only', repo: workspaceRepo, originalInput: input, missingContext: ['map_scope'],
        });
      }
      expect(await counts()).toEqual(before);
    },
  );

  it('保留显式仓库开头的完整原话，停止无范围写入', async () => {
    const before = await counts();
    const input = explicitWorkspaceRequest;
    const preview = await post('execute', { input, dry_run: true });
    expect(preview.body).toMatchObject({
      parsed: { originalInput: input, intentType: 'coding_change', prdDraft: null, codingRequest: { write: true } },
      executed: null,
    });
    for (const endpoint of ['execute', 'create']) {
      const response = await post(endpoint, { input });
      expect(response.body.codingIntake).toEqual({
        status: 'read_only', repo: workspaceRepo, originalInput: input, missingContext: ['map_scope'],
      });
    }
    const toTasks = await request(app).post('/api/brain/intent-to-tasks').send({ input });
    expect(toTasks.body).toMatchObject({
      codingIntake: { status: 'read_only', repo: workspaceRepo, missingContext: ['map_scope'] },
      tasksCreated: [],
    });
    expect(await counts()).toEqual(before);
  });

  it('文件名包含常用代码词仍是明确目标', async () => {
    const input = '在 GitHub 仓库 perfectuser21/zenithjoy-workspace 修复 code.js。';
    const preview = await post('execute', { input, dry_run: true });
    expect(preview.body.parsed).toMatchObject({
      originalInput: input, intentType: 'coding_change', codingRequest: { write: true, clearTarget: true },
    });
  });

  it('显式仓库开头仍区分分析、引用和不明仓库', async () => {
    const before = await counts();
    for (const [input, expectedRepo, missing] of [
      ['在 GitHub 仓库 perfectuser21/zenithjoy-workspace 先分析 AGENTS.md 的候选交付说明。', workspaceRepo, 'write_authorization'],
      ['在 GitHub 仓库 `https://github.com/perfectuser21/zenithjoy-workspace` 如何补充交付说明？', workspaceRepo, 'write_authorization'],
      ['在 GitHub 仓库 perfectuser21/zenithjoy-workspace 补充 AGENTS.md 说明的建议，只给建议。', workspaceRepo, 'write_authorization'],
      ['在 GitHub 仓库 perfectuser21/zenithjoy-workspace 的 AGENTS.md 有一段候选交付说明。', workspaceRepo, 'write_authorization'],
      ['在 GitHub 仓库 another-owner/unregistered-repo 补充开发文档，参考 Cecelia 的开发文档。', null, 'repo'],
    ]) {
      const response = await post('execute', { input });
      expect(response.body.codingIntake, input).toMatchObject({
        status: 'read_only', repo: expectedRepo, originalInput: input, missingContext: expect.arrayContaining([missing]),
      });
    }
    expect(await counts()).toEqual(before);
  });

  it('真实地图范围与 Git 基线齐备时进入现有 Workspace 开发路径', async () => {
    await seedWorkspaceScope();
    workspaceCheckout = await mkdtemp(join(tmpdir(), 'workspace-intake-git-'));
    const git = (...args) => execFileSync('git', args, { cwd: workspaceCheckout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '--quiet');
    git('-c', 'user.name=Workspace Intake Test', '-c', 'user.email=intake@example.test',
      'commit', '--quiet', '--allow-empty', '-m', 'fixture');
    const workspaceHead = git('rev-parse', 'HEAD');
    git('update-ref', 'refs/remotes/origin/main', workspaceHead);
    vi.stubEnv('REPO_ROOT_ZENITHJOY', workspaceCheckout);

    const input = explicitWorkspaceRequest;
    const before = await counts();
    const body = { input, options: { mapScope: [workspaceMapNode] } };
    let response;
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', 'workspace-intake-fixture');
    try {
      expect((await post('execute', body)).status).toBe(401);
      expect(await counts()).toEqual(before);
      response = await request(app).post('/api/brain/intent/execute')
        .set('X-Internal-Token', 'workspace-intake-fixture').send(body);
    } finally {
      vi.stubEnv('CECELIA_INTERNAL_TOKEN', '');
    }
    expect(response.body.codingIntake).toMatchObject({ status: 'accepted', repo: workspaceRepo });
    const [task] = response.body.executed.result.tasks;
    expect(task).toMatchObject({ description: input, prd_content: null, task_type: 'codex_dev',
      payload: { base_repo: 'perfectuser21/' + workspaceRepo, base_sha: workspaceHead } });
    expect((await client.query('SELECT pipeline,repo,map_scope,evidence FROM work_routing_receipts WHERE task_id=$1',
      [task.id])).rows).toEqual([expect.objectContaining({
      pipeline: 'agent_development', repo: workspaceRepo, map_scope: [workspaceMapNode],
      evidence: expect.objectContaining({ base_sha: workspaceHead }),
    })]);
    expect(await counts()).toEqual({ projects: before.projects, tasks: before.tasks + 1 });
  });

  it('已发布的根 AGENTS.md 精确归属支持只读预览、授权建单和跨入口重放', async () => {
    const input = explicitWorkspaceRequest.replace('补充 P-Stack', '更新 P-Stack').replace('查看独立验收结果', '查看独立验收回执');
    const exactNode = 'workspace_root_doc_owner';
    await client.query(`INSERT INTO map_projection_nodes(run_id,node_id,node_type,node_key,name,attributes)
      VALUES($1,$2,'capability',$3,'开发入口',$4)`,
    [workspaceRun, randomUUID().replaceAll('-', '').repeat(2), exactNode, { exact_paths: ['AGENTS.md'] }]);
    const before = await counts();
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', 'workspace-intake-fixture');
    try {
      const preview = await post('execute', { input, dry_run: true });
      expect(preview.body).toMatchObject({ codingIntake: { status: 'ready', repo: workspaceRepo }, executed: null });
      expect(await counts()).toEqual(before);
      expect((await post('execute', { input })).status).toBe(401);
      expect(await counts()).toEqual(before);
      const signed = (route, body) => request(app).post('/api/brain/' + route)
        .set('X-Internal-Token', 'workspace-intake-fixture').send(body);
      for (const [badInput, options] of [
        [input.replace('根目录 AGENTS.md', '根目录 docs/AGENTS.md'), {}],
        [input.replace('根目录 AGENTS.md', '根目录 ./AGENTS.md'), {}],
        [input.replace('根目录 AGENTS.md', '根目录 README.md'), { targetFile: 'AGENTS.md' }],
        [input.replace('在 GitHub 仓库 perfectuser21/zenithjoy-workspace ', ''), { repoHint: workspaceRepo }],
        [input.replace('根目录 AGENTS.md', '根目录 AGENTS.md 和 README.md'), {}],
      ]) {
        const response = await signed('intent/execute', { input: badInput, options });
        expect(response.body.codingIntake?.status, badInput).toBe('read_only');
      }
      expect(await counts()).toEqual(before);

      const existing = await signed('intent/execute', { input: explicitWorkspaceRequest });
      expect(existing.body.executed?.result.tasks[0].payload.map_scope).toEqual([workspaceMapNode]);
      expect(await counts()).toEqual(before);

      const accepted = await signed('intent/execute', { input });
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
      expect(accepted.body.codingIntake?.status).toBe('accepted');
      const [task] = accepted.body.executed.result.tasks;
      expect(task.payload.map_scope).toEqual([exactNode]);
      const replay = await signed('intent-to-tasks', { input });
      expect(replay.body.tasksCreated.map(({ id }) => id)).toEqual([task.id]);

      await client.query(`INSERT INTO map_projection_nodes(run_id,node_id,node_type,node_key,name,attributes)
        VALUES($1,$2,'capability','ambiguous_owner','另一个负责人',$3)`,
      [workspaceRun, randomUUID().replaceAll('-', '').repeat(2), { exact_paths: ['AGENTS.md'] }]);
      const ambiguous = await signed('intent/execute', { input: input.replace('验收回执', '验收来源') });
      expect(ambiguous.body.codingIntake?.status).toBe('read_only');
      await client.query('DELETE FROM map_projection_nodes WHERE node_key=$1', [exactNode]);
      const replacedOwnerReplay = await signed('intent/create', { input });
      expect(replacedOwnerReplay.body.created?.tasks.map(({ id }) => id)).toEqual([task.id]);
      await client.query("DELETE FROM map_projection_nodes WHERE node_key='ambiguous_owner'");
      expect(await counts()).toEqual({ projects: before.projects, tasks: before.tasks + 1 });
    } finally {
      vi.stubEnv('CECELIA_INTERNAL_TOKEN', '');
      await client.query('DELETE FROM map_projection_nodes WHERE node_key=$1', [exactNode]);
    }
  });

  it.each([
    '根目录 AGENTS.md 和 Dockerfile',
    'Dockerfile 和根目录 AGENTS.md',
    '根目录 AGENTS.md 和 site.css',
    '根目录 AGENTS.md 和 schema.sql',
    '根目录 AGENTS.md 和 .env',
    '根目录 AGENTS.md 和 `OtherTarget`',
    '根目录 AGENTS.md。另修改任意文件 BuildConfig',
    '根目录 AGENTS.md，另外修改 BuildConfig',
  ])('明确要求额外文件 %s 时需要显式地图范围', async (target) => {
    const nodeId = randomUUID().replaceAll('-', '').repeat(2);
    await client.query(`INSERT INTO map_projection_nodes(run_id,node_id,node_type,node_key,name,attributes)
      VALUES($1,$2,'capability','workspace_root_doc_owner','开发入口',$3)`,
    [workspaceRun, nodeId, { exact_paths: ['AGENTS.md'] }]);
    const before = await counts();
    const input = explicitWorkspaceRequest.replace('根目录 AGENTS.md', target);
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', 'workspace-intake-fixture');
    try {
      const response = await request(app).post('/api/brain/intent/execute')
        .set('X-Internal-Token', 'workspace-intake-fixture').send({ input });
      expect(response.status).toBe(200);
      expect(response.body.codingIntake).toMatchObject({ status: 'read_only', missingContext: ['map_scope'] });
      expect(await counts()).toEqual(before);
    } finally {
      vi.stubEnv('CECELIA_INTERNAL_TOKEN', '');
      await client.query('DELETE FROM map_projection_nodes WHERE node_id=$1', [nodeId]);
    }
  });

  it('只有仓库和模糊改动动词时，即使授权和地图齐备也保持只读', async () => {
    const before = await counts();
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', 'workspace-intake-fixture');
    try {
      for (const command of ['补充一下', '更改一下', '补充仓库']) {
        const input = '在 GitHub 仓库 perfectuser21/zenithjoy-workspace ' + command;
        const response = await request(app).post('/api/brain/intent/execute')
          .set('X-Internal-Token', 'workspace-intake-fixture').send({ input, options: { mapScope: [workspaceMapNode] } });
        expect(response.body).toMatchObject({
          parsed: { intentType: 'coding_change', codingRequest: { write: true, clearTarget: false } },
          codingIntake: { status: 'read_only', repo: workspaceRepo, missingContext: ['change_target'] },
          executed: null,
        });
      }
    } finally {
      vi.stubEnv('CECELIA_INTERNAL_TOKEN', '');
    }
    expect(await counts()).toEqual(before);
  });

  it('建议、仓名冲突与普通工作区语境不会被当作 Workspace 开发授权', async () => {
    const before = await counts();
    const advice = await post('execute', { input: '给 ZenithJoy Workspace 的开发文档提几条改进建议，只给建议。' });
    expect(advice.body.codingIntake).toMatchObject({
      status: 'read_only', repo: workspaceRepo, missingContext: expect.arrayContaining(['write_authorization']),
    });
    const conflict = await post('execute', { input: workspaceRequest('ZenithJoy Workspace'), options: { repoHint: 'cecelia' } });
    expect(conflict.body.codingIntake).toMatchObject({ status: 'read_only', repo: null, missingContext: ['repo'] });
    for (const input of ['我想给 Workspace 的工作区添加一个共享会议。', '我想给我的工作区新增一张白板。']) {
      const response = await post('execute', { input, dry_run: true });
      expect(response.body.parsed.codingRequest).toBeUndefined();
    }
    for (const input of ['Please update my workspace README.', 'Please update my Workspace README.',
      '请更新我的 Workspace 的开发文档。']) {
      const response = await post('execute', { input, options: { mapScope: [workspaceMapNode] } });
      expect(response.body.codingIntake).toMatchObject({
        status: 'read_only', repo: null, missingContext: ['repo'],
      });
    }
    expect(await counts()).toEqual(before);
  });
});

describe('现役自然语言编码入口', () => {
  it('直接指名仓库的中文修复命令沿编码入口核对仓库与授权', async () => {
    const before = await counts();
    const skills = 'perfectuser21/zenithjoy-skills';
    const classroom = 'perfectuser21/classroom-exam-platform';
    const fileRepair = '请修复 ' + skills + ' 的 dev/scripts/read-poteto-play.sh 离线读取失败。';
    const pageRepair = '给 ' + classroom + ' 修复登录后刷新白屏的问题。';
    await client.query(`INSERT INTO map_scope_repositories(scope_key,repo,adapter_key,adapter_config)
      VALUES('zenithjoy-skills','zenithjoy-skills','legacy-ledger-v1',$1)
      ON CONFLICT (scope_key,repo) DO UPDATE SET adapter_config=EXCLUDED.adapter_config`,
    [{ source_repo: skills }]);

    const preview = input => post('create', { input, options: { createProject: false, createTasks: false } });
    for (const [input, repoHint, expectedRepo, missing] of [
      [fileRepair, skills, 'zenithjoy-skills', 'map_scope'],
      [pageRepair, classroom, null, 'repo'],
    ]) {
      const response = await preview(input);
      expect(response.body).toMatchObject({
        parsed: { originalInput: input, intentType: 'coding_change', prdDraft: null,
          codingRequest: { write: true, clearTarget: true, changeKind: 'bugfix', repoHint } },
        codingIntake: { status: 'read_only', repo: expectedRepo, missingContext: [missing] },
        created: { project: null, tasks: [] },
      });
    }
    for (const [input, missing] of [
      [fileRepair + '只给建议。', 'write_authorization'],
      [pageRepair.replace(classroom, skills).replace('。', '是什么意思？'), 'write_authorization'],
      ['给 ' + skills + ' 修复一下。', 'change_target'],
    ]) {
      expect((await preview(input)).body.codingIntake).toMatchObject({
        status: 'read_only', missingContext: expect.arrayContaining([missing]),
      });
    }
    const conflicting = await post('create', { input: fileRepair, options: {
      repoHint: workspaceRepo, createProject: false, createTasks: false,
    } });
    expect(conflicting.body.codingIntake).toMatchObject({ status: 'read_only', repo: null, missingContext: ['repo'] });
    expect((await preview('给 ' + skills + ' 修复建议，涉及登录页面。')).body.parsed.codingRequest?.write).not.toBe(true);
    expect((await preview('给客服提几个改善客户体验的建议。')).body.parsed.codingRequest).toBeUndefined();
    expect(await counts()).toEqual(before);
    const registeredRepair = pageRepair.replace(classroom, 'perfectuser21/' + workspaceRepo);
    const body = { input: registeredRepair, options: { mapScope: [workspaceMapNode], createProject: false } };
    vi.stubEnv('CECELIA_INTERNAL_TOKEN', 'registered-repair-fixture');
    try {
      for (const input of [
        '给 perfectuser21/zenithjoy-workspace 修复刷新白屏的建议。',
        '请修复 perfectuser21/zenithjoy-workspace 的刷新白屏问题，只分析原因，不要修复。',
      ]) {
        const response = await request(app).post('/api/brain/intent/create')
          .set('X-Internal-Token', 'registered-repair-fixture').send({ ...body, input });
        expect(response.body.codingIntake, input).toMatchObject({
          status: 'read_only', missingContext: expect.arrayContaining(['write_authorization']),
        });
        expect(await counts()).toEqual(before);
      }
      expect((await post('create', body)).status).toBe(401);
      expect(await counts()).toEqual(before);
      const authorized = await request(app).post('/api/brain/intent/create')
        .set('X-Internal-Token', 'registered-repair-fixture').send(body);
      expect(authorized.body).toMatchObject({
        codingIntake: { status: 'accepted', repo: workspaceRepo },
        created: { tasks: [expect.objectContaining({ description: registeredRepair, task_type: 'codex_dev' })] },
      });
      expect(await counts()).toEqual({ ...before, tasks: before.tasks + 1 });
    } finally {
      vi.stubEnv('CECELIA_INTERNAL_TOKEN', '');
    }
  });

  it.each([
    '文件`apps/server/src/routes/workspaces/files/mashupZip.ts`和 `Dockerfile`',
    '根目录`CODE_OF_CONDUCT.md`',
  ])('受管执行权不能令未登记的明确文件变成可写范围：%s', async target => {
    const input = `在 GitHub 仓库 ${repo}，请修改${target}。`;
    const before = await counts();
    const response = await post('create', { input, options: { createTasks: false, createProject: false } });
    expect(response.body.codingIntake).toMatchObject({ status: 'read_only', missingContext: ['map_scope'] });
    expect(await counts()).toEqual(before);
  });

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

checkInvestigationIntake(() => client);
