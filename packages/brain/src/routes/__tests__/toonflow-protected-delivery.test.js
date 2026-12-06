import { afterEach, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const boundary = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('../../db.js', async () => ({
  default: (await import('./helpers/task-mutation-pool.js')).taskMutationFixturePool((...args) => boundary.query(...args)),
}));
vi.mock('../../event-bus.js', () => ({ emit: vi.fn() }));
vi.mock('../../task-updater.js', () => ({ blockTask: vi.fn() }));
vi.mock('../../github-credentials.js', () => ({ resolveGitHubToken: async () => 'fixture-token' }));
import { registerTaskStatusRoutes } from '../tasks-status.js';
import { assertToonflowOrdinaryPaths } from '../../lib/managed-github-candidate.js';
import {
  matchesToonflowProtectedDelivery, TOONFLOW_PROTECTED_DELIVERY_POLICY,
} from '../../lib/toonflow-protected-delivery-policy.js';

const taskId = 'f8200cb1-4337-4c5f-b195-84318f51aced';
const runId = 'd40ebc0f-e2d5-4e7c-baf3-5042e9886c74';
const receiptId = '1f8f15ca-c96c-4d77-a73e-8cb37a3764a3';
const repo = 'perfectuser21/zenithjoy-toonflow';
const branch = 'cp-12060725-toonflow-mashup-integration';
const base = '30afc6023ed9e06ee9b7041ab5167398e429bb7b';
const head = 'de6bf26991226ca244e1c8259c6da5dff6538773';
const tree = '6de3eee98c30d4213bd38a582e374bc025c1d3c4';
const actor = 'brain-tick-8';
const pr = 131;
const prUrl = `https://github.com/${repo}/pull/${pr}`;
const changedPaths = [
  'apps/server/src/app.ts', 'apps/server/src/router.ts', 'apps/server/src/routes/ai/media/generate.ts',
  'apps/server/src/routes/ai/media/voiceClone/list.ts', 'apps/server/src/routes/ai/media/voiceClone/synthesize.ts',
  'apps/server/src/routes/mashup/materials/save.ts', 'apps/server/src/routes/mashup/runs/candidates.ts',
  'apps/server/src/routes/mashup/runs/create.ts', 'apps/server/src/routes/mashup/runs/render.ts',
  'apps/server/src/routes/multiTenant/voiceClone/save.ts', 'apps/server/src/utils.ts',
  'apps/server/src/utils/media/generation.ts', 'apps/server/src/utils/media/provider.ts',
  'apps/server/src/utils/media/schemas.ts', 'apps/server/src/utils/media/scriptMashup.test.ts',
  'apps/server/src/utils/media/scriptMashup.ts', 'apps/server/src/utils/media/tasks.ts',
  'apps/server/src/utils/multiTenant/mashupMaterials.ts', 'apps/server/src/utils/multiTenant/runtime.ts',
  'apps/server/src/utils/plugins/initialize.ts', 'apps/server/src/utils/plugins/trustedNodeInitialization.test.ts',
  'apps/server/src/utils/voiceClone.ts', 'apps/server/src/utils/workspace/index.ts', 'bun.lock',
  'packages/multiTenant/auth/namedPlatformAdmin.test.ts', 'packages/multiTenant/db/index.ts',
  'packages/multiTenant/db/migrateMashupMaterials.ts', 'packages/multiTenant/db/mysql.ts',
  'packages/multiTenant/db/schema.ts', 'packages/multiTenant/db/sqlite.ts', 'packages/nodeScaffold/src/nodeAi.ts',
  'packages/nodeScaffold/src/nodeAsr.ts', 'packages/nodeScaffold/src/values.ts', 'packages/nodeShared/package.json',
  'packages/nodeShared/src/contentRevision.ts', 'packages/nodeShared/src/videoProcessing.ts',
  'packages/nodes/audioGenerationNode/package.json', 'packages/nodes/audioGenerationNode/src/scriptVoicePreview.ts',
  'packages/nodes/scriptEditorNode/package.json', 'packages/nodes/scriptEditorNode/readme.md',
  'packages/nodes/scriptEditorNode/src/index.vue', 'packages/nodes/scriptEditorNode/src/scriptDocument.ts',
  'packages/nodes/scriptEditorNode/src/scriptVoicePanel.vue', 'packages/nodes/scriptEditorNode/tsconfig.json',
  'packages/nodes/scriptEditorNode/vite.config.ts', 'packages/nodes/videoNode/src/components/videoActions.vue',
  'packages/nodes/videoNode/src/index.vue', 'packages/providers/index.ts', 'packages/providers/package.json',
  'packages/providers/src/media/volcengine.ts', 'packages/providers/src/media/volcengineTts.ts',
  'packages/providers/types.d.ts', 'packages/toolScaffold/src/runtime.ts',
];

const selection = {
  actor, playbook: 'feature', source_revision: '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7',
  intent: '交付文案混剪候选', acceptance: ['专用 FFmpeg HTTP 回归与正式 CI 通过'],
};
const candidate = {
  schema_version: 1, task_id: taskId, stage: 'candidate', actor, repo, pr_number: pr, pr_url: prUrl,
  head_sha: head, run_id: runId, pr_state: 'OPEN', merged: false,
  evidence: [{ path: '/fixture/toonflow-pr131.json', sha256: 'b'.repeat(64) }],
};
const stage = {
  task_id: taskId, actor, playbook: selection.playbook, source_revision: selection.source_revision,
  pr_url: prUrl, head_sha: head, stage: 'candidate', verdict: 'recorded', pending_criteria: [],
  evidence: [{ criterion: selection.acceptance[0], ref: candidate.evidence[0].path, sha256: candidate.evidence[0].sha256 }],
};
const payload = {
  repo: 'zenithjoy-toonflow', base_repo: repo, base_ref: 'refs/heads/master', base_sha: base,
  branch, map_scope: ['toonflow_managed_coding'], routing_receipt_id: receiptId, current_run_id: runId,
  work_kind: 'coding_mutation', orchestrator: 'codex-bridge',
};
const task = {
  id: taskId, status: 'in_progress', claimed_by: actor, executor_kind: 'external-worker', task_type: 'codex_dev',
  payload, result: { coding_pathway_selection: selection },
};
const route = {
  payload_repo: payload.repo, payload_base_repo: repo, payload_base_ref: payload.base_ref,
  payload_base_sha: base, payload_branch: branch, payload_receipt_id: receiptId,
  claimed_by: actor, executor_kind: task.executor_kind, status: task.status,
  receipt_id: receiptId, repo: payload.repo, pipeline: 'agent_development', map_scope: payload.map_scope,
  impact_contract_required: false, evidence: { base_ref: payload.base_ref, base_sha: base, branch,
    protected_delivery_profile: {
      id: TOONFLOW_PROTECTED_DELIVERY_POLICY.id,
      policy_digest: TOONFLOW_PROTECTED_DELIVERY_POLICY.digest,
    } },
};

let server;
afterEach(async () => {
  vi.restoreAllMocks();
  boundary.query.mockReset();
  if (server) await new Promise(resolve => server.close(resolve));
  server = undefined;
});

it('正式候选登记入口接受中央策略固定的文案混剪受保护候选', async () => {
  let acceptUpdate = true;
  boundary.query.mockImplementation(async sql => {
    if (/LEFT JOIN LATERAL/.test(sql)) return { rows: [route] };
    if (/FROM tasks WHERE id = \$1/.test(sql)) return { rows: [task] };
    if (/UPDATE tasks SET/.test(sql)) return { rows: acceptUpdate
      ? [{ status: 'in_progress', updated_at: '2026-12-06' }] : [] };
    throw new Error(`未声明的数据库操作: ${sql}`);
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    const target = String(url);
    if (target === `https://api.github.com/repos/${repo}/pulls/${pr}`) return Response.json({
      number: pr, html_url: prUrl, state: 'open', draft: false, merged: false,
      head: { repo: { full_name: repo }, sha: head, ref: branch },
      base: { repo: { full_name: repo, default_branch: 'master' }, ref: 'master', sha: base },
    });
    if (target === `https://api.github.com/repos/${repo}/git/ref/heads/master`) {
      return Response.json({ ref: 'refs/heads/master', object: { type: 'commit', sha: base } });
    }
    if (target === `https://api.github.com/repos/${repo}/compare/${base}...${head}?per_page=100`) {
      return Response.json({ status: 'ahead', base_commit: { sha: base }, merge_base_commit: { sha: base },
        commits: [{ sha: 'c'.repeat(40) }, { sha: head, commit: { tree: { sha: tree } } }],
        total_commits: 2, ahead_by: 2, behind_by: 0,
        files: changedPaths.map(filename => ({ filename, status: filename.includes('/voiceClone/')
          || filename.includes('/mashup/') || filename.includes('scriptMashup')
          || filename.includes('migrateMashup') || filename.includes('contentRevision')
          || filename.includes('videoProcessing') || filename.includes('scriptEditorNode')
          || filename.includes('volcengine') ? 'added' : 'modified' })) });
    }
    return new Response(null, { status: 404 });
  });
  const app = express(); app.use(express.json());
  const router = express.Router(); registerTaskStatusRoutes(router); app.use('/api/brain', router);
  server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });

  const response = await request(server).patch(`/api/brain/tasks/${taskId}`).send({
    result: { ship_candidate: { ...candidate, run_id: undefined }, coding_pathway_stage_verification: stage },
  });

  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect(boundary.query).toHaveBeenCalledWith(expect.stringContaining('UPDATE tasks SET'), expect.arrayContaining([
    expect.stringMatching(new RegExp(`"head_sha":"${head}".*"run_id":"${runId}"`)), taskId,
  ]));
  expect(boundary.query.mock.calls.find(([sql]) => /UPDATE tasks SET/.test(sql))[0])
    .toMatch(/payload->>'current_run_id'.*payload->>'routing_receipt_id'.*payload->>'base_sha'/s);

  acceptUpdate = false;
  const stale = await request(server).patch(`/api/brain/tasks/${taskId}`).send({
    result: { ship_candidate: { ...candidate, run_id: undefined }, coding_pathway_stage_verification: stage },
  });
  expect(stale.status).toBe(409);
  expect(stale.body.code).toBe('TOONFLOW_CODING_CANDIDATE_STALE');
});

it.each([
  ['owner 漂移', context => { context.task.claimed_by = 'other-owner'; }],
  ['HEAD 与 base 相同', context => { context.candidate.head_sha = base; }],
  ['base 漂移', context => { context.task.payload.base_sha = 'a'.repeat(40); }],
  ['task 漂移', context => { context.task.id = 'other-task'; }],
  ['run 漂移', context => { context.candidate.run_id = 'other-run'; }],
  ['route 漂移', context => { context.route.receipt_id = 'other-receipt'; }],
  ['branch 漂移', context => { context.task.payload.branch = 'other-branch'; }],
  ['result 自报路径不能授权 owner 漂移', context => {
    context.task.claimed_by = 'other-owner'; context.candidate.paths = changedPaths;
  }],
])('中央策略拒绝%s', (_label, mutate) => {
  const context = structuredClone({ task, route, candidate });
  mutate(context);
  expect(matchesToonflowProtectedDelivery(
    context, [...TOONFLOW_PROTECTED_DELIVERY_POLICY.paths], tree,
    [...TOONFLOW_PROTECTED_DELIVERY_POLICY.protectedPaths],
  )).toBe(false);
});

it('中央策略拒绝无效 tree 和未登记回执策略', () => {
  expect(matchesToonflowProtectedDelivery(
    structuredClone({ task, route, candidate }), [...TOONFLOW_PROTECTED_DELIVERY_POLICY.paths], 'invalid-tree',
    [...TOONFLOW_PROTECTED_DELIVERY_POLICY.protectedPaths],
  )).toBe(false);
  const context = structuredClone({ task, route, candidate });
  delete context.route.evidence.protected_delivery_profile;
  expect(matchesToonflowProtectedDelivery(context, [...TOONFLOW_PROTECTED_DELIVERY_POLICY.paths], tree,
    [...TOONFLOW_PROTECTED_DELIVERY_POLICY.protectedPaths])).toBe(false);
});

it('同一中央策略可绑定第二个独立 task/run/owner/HEAD，无需修改策略数据', () => {
  const context = structuredClone({ task, route, candidate });
  context.task.id = context.candidate.task_id = '75d6b532-0b25-4d39-81a1-24159aa8985b';
  context.task.claimed_by = context.candidate.actor = 'successor-worker';
  context.task.payload.current_run_id = 'new-run';
  context.candidate.run_id = 'new-run';
  context.candidate.head_sha = 'a'.repeat(40);
  expect(matchesToonflowProtectedDelivery(context,
    ['apps/server/src/router.ts', 'packages/nodes/scriptEditorNode/src/scriptVoicePanel.vue'],
    'b'.repeat(40), ['apps/server/src/router.ts'])).toBe(true);
});

it('未登记范围、额外保护文件及 rename/copy 两端仍被真实 compare 拒绝，普通路径不回归', async () => {
  let files = [{ filename: 'apps/server/src/lib/middleware.ts', status: 'modified' }];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    const target = String(url);
    if (target.includes('/compare/')) return Response.json({
      status: 'ahead', base_commit: { sha: base }, merge_base_commit: { sha: base },
      commits: [{ sha: head, commit: { tree: { sha: tree } } }],
      total_commits: 1, ahead_by: 1, behind_by: 0, files,
    });
    return new Response(null, { status: 404 });
  });

  await expect(assertToonflowOrdinaryPaths(head, base)).resolves.toBeUndefined();
  files = [{ filename: 'apps/server/src/router.ts', status: 'modified' }];
  await expect(assertToonflowOrdinaryPaths(head, base)).rejects.toMatchObject({ code: 'TOONFLOW_CODING_PROTECTED_PATH' });
  files = TOONFLOW_PROTECTED_DELIVERY_POLICY.paths.map(filename => ({ filename, status: 'modified' }));
  files.push({ filename: '.github/workflows/injected.yml', status: 'added' });
  await expect(assertToonflowOrdinaryPaths(head, base, { task, route, candidate }))
    .rejects.toMatchObject({ code: 'TOONFLOW_CODING_PROTECTED_PATH' });
  files = TOONFLOW_PROTECTED_DELIVERY_POLICY.paths.map(filename => ({ filename, status: 'modified' }));
  files[0] = { filename: files[0].filename, previous_filename: 'apps/server/src/router.ts', status: 'renamed' };
  await expect(assertToonflowOrdinaryPaths(head, base, { task, route, candidate }))
    .rejects.toMatchObject({ code: 'TOONFLOW_CODING_PROTECTED_PATH' });
});
