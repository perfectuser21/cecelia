import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import actions from '../../routes/actions.js';
import { registerTaskStatusRoutes } from '../../routes/tasks-status.js';
import { buildHandoff } from '../../handoff.js';
import chat from '../../routes/brain-meta.js';
import { createRoutedTask } from '../../work-routing-store.js';

const app = express();
app.use(express.json());
const lifecycle = express.Router();
registerTaskStatusRoutes(lifecycle);
app.use('/api/brain', actions, chat, lifecycle);
const slug = 'perfectuser21/zenithjoy-workspace';
const sha = '1'.repeat(40);
const blob = '2'.repeat(40);
const tree = '3'.repeat(40);
const path = 'src/test/refresh.js';
const input = '给 perfectuser21/zenithjoy-workspace 修复导入清单后刷新白屏的问题。';

export function checkInvestigationIntake(getClient) {
  it.each([
    '在 GitHub 仓库 perfectuser21/zenithjoy-toonflow，请修改文件`apps/server/src/routes/workspaces/files/mashupZip.ts`和 `Dockerfile`。',
    '在 GitHub 仓库 perfectuser21/zenithjoy-toonflow，请修改根目录`CODE_OF_CONDUCT.md`。',
    '请修复 Toonflow 的 Dockerfile。',
    '在 GitHub 仓库 perfectuser21/zenithjoy-toonflow，请修复 Dockerfile 的构建脚本报错。',
    '请修改 perfectuser21/zenithjoy-toonflow 的文件 `Dockerfile`。',
  ])('已授予仓级执行权仍需核实点名文件的实际归属：%s', async input => {
    const response = await request(app).post('/api/brain/intent/create').send({ input, options: { createTasks: false, createProject: false } });
    expect(response.body.created).toEqual({ project: null, tasks: [] });
    expect(response.body.codingIntake).toMatchObject({ status: 'read_only', missingContext: expect.arrayContaining(['map_scope']) });
  });

  describe('受信原请求的 P-Stack 调查接力', () => {
    it('带仓库位置助词的原始报障沿普通只读预览核实归属', async () => {
      const repo = 'ci-templates';
      const input = '请修复 perfectuser21/ci-templates 里，评审先通过、CI 后通过，PR 就没有人继续跟进收尾的问题。';
      await getClient().query(`INSERT INTO map_scope_repositories(scope_key,repo,adapter_key,adapter_config)
        VALUES($1,$1,'legacy-ledger-v1',$2) ON CONFLICT DO NOTHING`, [repo, { source_repo: 'perfectuser21/' + repo }]);
      const response = await request(app).post('/api/brain/intent/create').send({ input, options: { createTasks: false } }).expect(200);
      expect(response.body).toMatchObject({ parsed: { originalInput: input, intentType: 'coding_change', codingRequest: { write: true } },
        codingIntake: { repo, status: 'read_only' }, created: { tasks: [] } });
    });

    it('只读调查绑定真实仓和默认版本，聊天、流式与执行重放复用原单', async () => {
      const db = getClient();
      const originalFetch = globalThis.fetch;
      let remoteCalls = 0;
      let remoteRepo = {};
      const credential = 'investigation-intake-test';
      vi.stubEnv('CECELIA_INTERNAL_TOKEN', credential);
      vi.stubGlobal('fetch', async (url, options) => {
        if (String(url) === 'https://api.github.com/repos/' + slug + '/git/commits/' + sha)
          return Response.json({ tree: { sha: tree } });
        if (String(url) === 'https://api.github.com/repos/' + slug + '/git/trees/' + tree + '?recursive=1')
          return Response.json({ truncated: false, tree: [{ type: 'blob', mode: '100644', path, sha: blob }] });
        expect(String(url)).toBe('https://api.github.com/graphql');
        expect(JSON.parse(options.body).variables).toEqual({ owner: 'perfectuser21', name: 'zenithjoy-workspace' });
        remoteCalls++;
        return Response.json({ data: { repository: { nameWithOwner: slug, isArchived: false,
          viewerPermission: 'WRITE', defaultBranchRef: { name: 'main', target: { oid: sha } }, ...remoteRepo } } });
      });
      const post = (url, body, trusted = true) => {
        const req = request(app).post('/api/brain/' + url);
        return (trusted ? req.set('X-Internal-Token', credential) : req).send(body);
      };
      const count = async () => Number((await db.query('SELECT count(*) FROM tasks')).rows[0].count);
      try {
        const before = await count();
        await post('orchestrator/chat', { message: input }, false).expect(200);
        await post('intent/create', { input, options: { createTasks: false } }).expect(200);
        await post('intent/execute', { input, dry_run: true }).expect(200);
        await post('intent/create', { input, options: { mapScope: [] } }).expect(200);
        await post('orchestrator/chat', { message: input + '只分析，不要修改。' }).expect(200);
        expect(await count()).toBe(before);
        for (const consent of ['等我确认后再动手。', '请先跟我确认，再开始修改。']) {
          await post('orchestrator/chat', { message: input + consent }).expect(200);
        }
        expect(await count()).toBe(before);
        expect(remoteCalls).toBe(0);
        for (const denied of [{ viewerPermission: 'READ' }, { isArchived: true }, { nameWithOwner: 'unrelated/repo' }]) {
          remoteRepo = denied;
          const unavailable = await post('intent/create', { input }).expect(200);
          expect(unavailable.body.codingIntake.status).toBe('read_only');
          expect(await count()).toBe(before);
        }
        remoteRepo = {};
        const initialRemoteCalls = remoteCalls;
        const chatResult = (await post('orchestrator/chat', { message: input }).expect(200)).body;
        expect(chatResult).toMatchObject({ intent: 'coding_change', codingIntake: { status: 'investigating' },
          task_id: expect.any(String), reply: expect.stringContaining('调查') });
        const id = chatResult.task_id;
        const frozen = { original_input: input, source_repo: slug, repo: 'zenithjoy-workspace',
          base_ref: 'refs/heads/main', base_sha: sha, source_revision: '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7' };
        const { rows } = await db.query(`SELECT t.task_type,t.description,t.payload,r.source,r.source_id,r.work_kind,r.evidence
          FROM tasks t JOIN work_routing_receipts r ON t.id=r.task_id WHERE t.id=$1`, [id]);
        expect(rows).toEqual([expect.objectContaining({ task_type: 'research', source: 'conversation',
          source_id: expect.stringMatching(/^coding-investigation:[a-f0-9]{64}$/), work_kind: 'research',
          description: expect.stringContaining('investigation'), evidence: expect.objectContaining({ coding_investigation: expect.objectContaining(frozen) }),
          payload: expect.objectContaining({ coding_investigation: expect.objectContaining(frozen) }) })]);
        expect((await post('intent/create', { input }).expect(200)).body.created.tasks[0].id).toBe(id);
        expect((await post('intent/execute', { input }).expect(200)).body.codingIntake.status).toBe('investigating');
        const stream = await post('orchestrator/chat/stream', { message: input }).expect(200);
        expect(stream.text).toContain(id);
        expect(await count()).toBe(before + 1);
        expect(remoteCalls - initialRemoteCalls).toBe(1);
        await expect(createRoutedTask(db, { source: 'conversation', source_id: rows[0].source_id,
          title: '伪造调查', mutation_intent: 'read_only', requested_task_type: 'research', declared_domain: 'research',
          metadata: { coding_investigation: frozen } })).rejects.toThrow(/investigation/);
        const owner = 'intake_developer_documentation';
        const node = await db.query(`UPDATE map_projection_nodes SET attributes=jsonb_build_object('exact_paths',$2::jsonb)
          WHERE node_key=$1 RETURNING node_id`, [owner, JSON.stringify([path])]);
        expect(node.rowCount).toBe(1);
        const taskPath = '/api/brain/tasks/' + id;
        const patch = body => request(app).patch(taskPath).set('X-Internal-Token', credential).send(body);
        await patch({ status: 'in_progress' }).expect(200);
        const handoff = buildHandoff({ task_id: id, title: '修复前调查', verdict: 'PASS',
          done: ['已确认导入刷新后的出错文件'], next_steps: [{ kind: 'dispatch_headless', title: '按证据修复刷新',
            map_scope_hint: [owner], coding_investigation: { intent: '让导入清单在刷新后可读', acceptance: ['刷新显示原清单'],
              evidence: [{ path, blob_sha: blob }] } }] });
        const complete = await patch({ status: 'completed', result: { handoff } });
        expect(complete.status, JSON.stringify(complete.body)).toBe(200);
        const children = () => db.query(`SELECT t.id,t.description,t.task_type,r.evidence,r.map_scope FROM tasks t
          JOIN work_routing_receipts r ON r.task_id=t.id WHERE t.parent_task_id=$1`, [id]);
        const first = (await children()).rows;
        expect(first, JSON.stringify(complete.body.relay)).toEqual([expect.objectContaining({ task_type: 'codex_dev',
          description: expect.stringContaining('刷新显示原清单'), map_scope: [owner], evidence: expect.objectContaining({ base_sha: sha }) })]);
        await patch({ result: { handoff } }).expect(200);
        expect((await children()).rows).toEqual(first);
        expect((await post('orchestrator/chat', { message: input })).body.task_id).toBe(id);
        expect(await count()).toBe(before + 2);
      } finally {
        vi.stubGlobal('fetch', originalFetch);
        vi.stubEnv('CECELIA_INTERNAL_TOKEN', '');
      }
    });
  });
}
