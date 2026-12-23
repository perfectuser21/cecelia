import express from 'express';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import { codingStageReceipt } from './helpers/coding-pathway-receipt.js';
import { investigationRevision } from '../../lib/coding-investigation-contract.js';
import { createCodingMergeGateRouter } from '../coding-merge-gate.js';
import { registerTaskInspectionRoutes } from '../tasks-inspection.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('Workspace 历史分期验收只读，回读与看护都拒绝缺证或原分支变化', async () => {
  const id = randomUUID();
  const result = codingStageReceipt(id);
  const { pr_number: pr, head_sha: head, actor } = result.ship_candidate;
  const repo = 'perfectuser21/zenithjoy-workspace', base = 'b'.repeat(40);
  result.ship_candidate.repo = repo;
  result.ship_candidate.pr_url = result.coding_pathway_stage_verification.pr_url = `https://github.com/${repo}/pull/${pr}`;
  const task = { id, task_type: 'dev', status: 'in_progress', executor_kind: 'headed-session', claimed_by: actor, result,
    payload: { repo: 'zenithjoy-workspace', work_kind: 'coding_mutation', mode: 'headed', headed_manual: 'true',
      base_sha: 'c'.repeat(40), branch: 'cp-headed-delivery', routing_receipt_id: randomUUID() } };
  const { coding_pathway_selection: selection, coding_pathway_stage_verification: stage } = task.result;
  selection.source_revision = stage.source_revision = investigationRevision;
  const digest = 'e'.repeat(64);
  const evidence = { sha256: 'f'.repeat(64), observation: '业务输出' };
  const trial = verdict => ({ verdict, thread_id: randomUUID(), events_sha256: 'a'.repeat(64) });
  const receipt = (approved = stage.pending_criteria) => {
    return {
      schema_version: 'poteto-independent-e2e/v1', task_id: task.id, repo, pr, base, head,
      development_actor: task.claimed_by, development_run_id: null, qa_run_id: randomUUID(),
      qa_actor: 'independent:qa', playbook: selection.playbook, source_revision: investigationRevision,
      verdict: 'PASS', codex: { base: trial('FAIL'), head: trial('PASS') },
      ...(approved.length && { stage_approval_sha256: digest }),
      evidence: [{ criterion: selection.acceptance[0], input_sha256: digest, base: evidence, head: evidence },
        ...stage.pending_criteria.map(criterion => ({ criterion, pending: 'after_merge',
          ...(approved.includes(criterion) && { stage_approval_sha256: digest }) }))],
    };
  };
  const branch = task.payload.branch;
  const pull = { number: pr, html_url: task.result.ship_candidate.pr_url, state: 'open', merged: false, draft: false,
    head: { ref: branch, sha: head, repo: { full_name: repo } },
    base: { ref: 'main', sha: base, repo: { full_name: repo, default_branch: 'main' } } };
  const token = 'fixture-internal-token';
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
  vi.stubEnv('GITHUB_TOKEN', 'fixture-github-token');
  vi.stubGlobal('fetch', async url => Response.json(String(url).endsWith('/git/ref/heads/main')
    ? { ref: 'refs/heads/main', object: { type: 'commit', sha: base } } : pull));
  const route = { id: task.payload.routing_receipt_id, task_id: task.id, repo: task.payload.repo,
    work_kind: 'coding_mutation', pipeline: 'headed_development', orchestrator: 'headed-session',
    canonical_task_type: 'dev', router_version: 'work-router-v1', map_scope_validation_version: 'active-business-node-v1',
    impact_contract_required: true, evidence: { branch, base_sha: task.payload.base_sha } };
  const pool = { query: async sql => {
    if (!sql.trimStart().startsWith('SELECT')) throw Error('历史回执仅供读取');
    return { rows: [sql.includes('FROM work_routing_receipts') ? route : task] };
  } };
  const app = express();
  app.use(express.json(), createCodingMergeGateRouter({ pool }));
  registerTaskInspectionRoutes(app, { receiptPool: pool });
  const post = independent_e2e => request(app).post('/candidate/independent').query({ repo, pr, head, base })
    .set('Authorization', 'Bearer ' + token).send({ independent_e2e });
  const read = () => request(app).get('/candidate/independent').query({ repo, pr, head, base })
    .set('Authorization', 'Bearer ' + token);
  const watch = () => request(app).get('/tasks/' + task.id + '/coding-merge-receipt').query({ pr, head, base });
  const approvedProof = receipt();
  await request(app).post('/candidate/independent/workspace/post-merge')
    .send({ post_merge: approvedProof }).expect(401);

  result.qa_stage_seal = { task_id: id, repo, pr, pr_url: pull.html_url, head, base,
    approved_criteria: stage.pending_criteria, approval_sha256: digest, qa_run_id: approvedProof.qa_run_id };
  for (const invalid of [receipt([]), receipt(stage.pending_criteria.slice(1)), { ...approvedProof, qa_actor: actor }]) {
    result.independent_e2e = { ...invalid, qa_run_id: approvedProof.qa_run_id };
    await read().expect(409);
    await watch().expect(409);
  }
  result.independent_e2e = approvedProof;
  await read().expect(200);
  await watch().expect(200);
  pull.head.ref = 'cp-altered';
  await read().expect(409);
  await watch().expect(409);
  pull.head.ref = branch;
  delete task.result.qa_stage_seal;
  await read().expect(409);
  await watch().expect(409);
  await post(approvedProof).expect(404);
  expect(result.qa_stage_seal).toBeUndefined();
});
