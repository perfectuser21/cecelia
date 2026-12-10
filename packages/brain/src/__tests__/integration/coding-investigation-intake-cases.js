import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import actions from '../../routes/actions.js';
import chat from '../../routes/brain-meta.js';
import { createRoutedTask } from '../../work-routing-store.js';

const app = express();
app.use(express.json());
app.use('/api/brain', actions, chat);
const slug = 'perfectuser21/zenithjoy-workspace';
const sha = '1'.repeat(40);
const input = '给 perfectuser21/zenithjoy-workspace 修复导入清单后刷新白屏的问题。';

export function checkInvestigationIntake(getClient) {
  describe('受信原请求的 P-Stack 调查接力', () => {
    it('只读调查绑定真实仓和默认版本，聊天、流式与执行重放复用原单', async () => {
      const db = getClient();
      const originalFetch = globalThis.fetch;
      let remoteCalls = 0;
      let remoteRepo = {};
      const credential = 'investigation-intake-test';
      vi.stubEnv('CECELIA_INTERNAL_TOKEN', credential);
      vi.stubGlobal('fetch', async (url, options) => {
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
        await post('orchestrator/chat', { message: input + '等我确认后再动手。' }).expect(200);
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
      } finally {
        vi.stubGlobal('fetch', originalFetch);
        vi.stubEnv('CECELIA_INTERNAL_TOKEN', '');
      }
    });
  });
}
