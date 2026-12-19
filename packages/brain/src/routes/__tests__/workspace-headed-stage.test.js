import express from 'express';
import { randomUUID, sign } from 'node:crypto';
import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import { fixture } from '../../../scripts/fleet-worker/qa-authored-delivery-fixture.js';
import { investigationRevision } from '../../lib/coding-investigation-contract.js';
import { createCodingMergeGateRouter } from '../coding-merge-gate.js';
import { registerTaskInspectionRoutes } from '../tasks-inspection.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('Workspace 有头候选只写入完整独立批准，验签回读与看护都拒绝缺印或原分支变化', async () => {
  const { task, pin, keys } = fixture({ headed: true, workspace: true });
  const { repo, pr, base, head } = pin;
  const { coding_pathway_selection: selection, coding_pathway_stage_verification: stage } = task.result;
  selection.source_revision = stage.source_revision = investigationRevision;
  const digest = 'e'.repeat(64);
  const evidence = { sha256: 'f'.repeat(64), observation: '业务输出' };
  const trial = verdict => ({ verdict, thread_id: randomUUID(), events_sha256: 'a'.repeat(64) });
  const receipt = (approved = stage.pending_criteria) => {
    const body = Buffer.from(JSON.stringify({
      schema_version: 'poteto-independent-e2e/v1', task_id: task.id, repo, pr, base, head,
      development_actor: task.claimed_by, development_run_id: null, qa_run_id: randomUUID(),
      qa_actor: 'independent:qa', playbook: selection.playbook, source_revision: investigationRevision,
      verdict: 'PASS', codex: { base: trial('FAIL'), head: trial('PASS') },
      ...(approved.length && { stage_approval_sha256: digest }),
      evidence: [{ criterion: selection.acceptance[0], input_sha256: digest, base: evidence, head: evidence },
        ...stage.pending_criteria.map(criterion => ({ criterion, pending: 'after_merge',
          ...(approved.includes(criterion) && { stage_approval_sha256: digest }) }))],
    }));
    return { body: body.toString('base64url'), signature: sign(null, body, keys.privateKey).toString('base64url') };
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
  const pool = { query: async (sql, params) => {
    if (sql.includes('FROM work_routing_receipts')) return { rows: [route] };
    if (sql.includes('UPDATE tasks')) {
      task.result = { ...task.result, independent_e2e: params[3], ...params[5] };
      return { rows: [task.result] };
    }
    return { rows: [task] };
  } };
  const cfg = { pool, independentPublicKey: keys.publicKey };
  const app = express();
  app.use(express.json(), createCodingMergeGateRouter(cfg));
  registerTaskInspectionRoutes(app, { receiptPool: pool, independentPublicKey: keys.publicKey });
  const post = independent_e2e => request(app).post('/candidate/independent').query({ repo, pr, head, base })
    .set('Authorization', 'Bearer ' + token).send({ independent_e2e });
  const read = () => request(app).get('/candidate/independent').query({ repo, pr, head, base })
    .set('Authorization', 'Bearer ' + token);
  const watch = () => request(app).get('/tasks/' + task.id + '/coding-merge-receipt').query({ pr, head, base });
  const signed = receipt();
  await post(receipt([])).expect(409);
  await post(receipt(stage.pending_criteria.slice(1))).expect(409);
  await post({ ...signed, signature: 'A'.repeat(86) }).expect(409);
  expect(task.result.independent_e2e).toBeUndefined();
  await post(signed).expect(200);
  expect(task.result.qa_stage_seal).toMatchObject({ approved_criteria: stage.pending_criteria,
    repo, head, base, approval_sha256: digest, signature: signed.signature });
  await read().expect(200);
  await watch().expect(200);
  pull.head.ref = 'cp-altered';
  await read().expect(409);
  await watch().expect(409);
  pull.head.ref = branch;
  delete task.result.qa_stage_seal;
  await read().expect(409);
  await watch().expect(409);
});
