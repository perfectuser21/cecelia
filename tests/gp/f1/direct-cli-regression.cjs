const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const root = process.cwd() + '/packages/brain/';
const contract = require(root + 'scripts/fleet-worker/qa-author-contract.cjs');

(async () => {
  const { directory } = await import(root + 'src/execution-directory/directory.js');
  const { createRegisteredCodingQaJob } = await import(root + 'src/lib/registered-coding-qa.js');
  const { codingStageReceipt } = await import(root + 'src/routes/__tests__/helpers/coding-pathway-receipt.js');
  const { createCodingMergeGateRouter } = await import(root + 'src/routes/coding-merge-gate.js');
  const { once } = require('node:events');
  const express = require('express');
  const localFetch = globalThis.fetch;
  const token = process.env.CECELIA_INTERNAL_TOKEN = randomUUID();
  process.env.GITHUB_TOKEN = randomUUID();
  const snapshot = { version: 'test', expiresAt: Date.now() + 30000,
    nodes: [{ canonical_id: 'us-mac-m4', state: 'active', machine_status: 'active', grants: [] }] };
  async function observe(staged, verified) {
    const id = randomUUID(), result = codingStageReceipt(id), c = result.ship_candidate;
    const base = 'b'.repeat(40), head = c.head_sha;
    const selection = result.coding_pathway_selection, stage = result.coding_pathway_stage_verification;
    stage.source_revision = selection.source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
    if (!staged) {
      stage.pending_criteria = [];
      selection.acceptance = selection.acceptance.slice(0, 1);
    }
    const task = { id, result, claimed_by: c.actor, task_type: 'dev', executor_kind: 'headed-session',
      status: 'in_progress', payload: { repo: 'cecelia', work_kind: 'coding_mutation',
        headed_manual: 'true', routing_receipt_id: randomUUID(), branch: 'cp-check', base_sha: base } };
    const receipt = { repo: c.repo, run_id: randomUUID(), development_run_id: null,
      criteria_sha256: contract.criteriaDigest(selection.acceptance), exit_code: 78 };
    const pr = c.pr_number, repo = c.repo;
    const pool = { query: async (sql, values) => {
      if (sql.includes("jsonb_set(result, '{coding_pathway_qa_failure}'")) {
        assert.equal(values[0], id);
        result.coding_pathway_qa_failure = values[1];
        return { rows: [], rowCount: 1 };
      }
      return { rows: [{ ...task, canonical_f1_required: false, canonical_f1_route_valid: true }] };
    } };
    const received = [];
    let current = head;
    globalThis.fetch = async url => {
      const { hostname, pathname } = new URL(url);
      assert.equal(hostname, 'api.github.com');
      if (pathname === '/repos/' + repo + '/git/ref/heads/main') {
        return Response.json({ ref: 'refs/heads/main', object: { type: 'commit', sha: base } });
      }
      assert.equal(pathname, '/repos/' + repo + '/pulls/' + pr);
      return Response.json({ number: pr, html_url: c.pr_url, state: 'open', draft: false, merged: false,
        head: { sha: current, ref: task.payload.branch, repo: { full_name: repo } },
        base: { sha: base, ref: 'main', repo: { full_name: repo, default_branch: 'main' } } });
    };
    const app = express();
    app.use(createCodingMergeGateRouter({ pool,
      transaction: (db, _id, fn) => fn(db), readCandidateImpact: async () => ({ required: false }),
      dispatchQa: async ({ action, candidate, task: original }) => {
        received.push({ action, id: original.id, head: candidate.head, base: candidate.base });
        return action === 'start' ? { status: 'started', run_id: receipt.run_id }
          : { ...receipt, status: 'exited', signal: null };
      } }));
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const endpoint = 'http://127.0.0.1:' + server.address().port + '/candidate/independent/';
      const call = async action => {
        const response = await localFetch(endpoint + action + '?' + new URLSearchParams({ task_id: id, repo, pr, base, head }),
          { method: action === 'start' ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token } });
        return [response.status, await response.json()];
      };
      current = 'd'.repeat(40);
      assert.deepEqual(await call('start'), [409, { verdict: 'blocked', code: 'CODING_MERGE_GITHUB_MISMATCH' }]);
      assert.deepEqual(received, []);
      current = head;
      assert.deepEqual(await call('start'), [202, { status: 'started', run_id: receipt.run_id }]);
      assert.equal(result.coding_pathway_qa_failure, undefined);
      assert.deepEqual(await call('inspect'), [200, { status: 'exited', run_id: receipt.run_id, exit_code: 78 }]);
      assert.deepEqual(received, ['start','inspect'].map(action => ({ action, id, head, base })));
    } finally {
      server.close();
      server.closeAllConnections();
    }
    const rejected = structuredClone(result.coding_pathway_qa_failure);
    assert.equal(rejected.code, 'CODING_MERGE_INDEPENDENT_CASE_MISSING');
    assert.equal(rejected.run_id, receipt.run_id);
    assert.ok(contract.authorBinding(task));
    const actions = [];
    const job = createRegisteredCodingQaJob({ isolated: () => false,
      verifyHeadedCandidate: async () => verified,
      dispatch: async ({ action }) => {
        actions.push(action);
        return { ...receipt, status: 'exited', signal: null };
      },
      advanceAuthor: async ({ candidate }) => {
        actions.push('case-author');
        assert.equal(candidate.head, head);
        return true;
      } });
    const stats = await directory.withSnapshot(snapshot, () => job(pool));
    assert.equal(stats.unavailable, 0);
    assert.deepEqual(result.coding_pathway_qa_failure, rejected);
    return { actions, started: stats.started };
  }
  assert.deepEqual(await observe(true, true), { actions: ['inspect', 'case-author'], started: 1 });
  assert.deepEqual(await observe(true, false), { actions: [], started: 0 });
  assert.deepEqual(await observe(false, true), { actions: [], started: 0 },
    '普通研发验收保留旧失败，不得再派测试草稿或额外审批');
})().catch(error => { console.error(error); process.exitCode = error.code === 'ERR_ASSERTION' ? 1 : 125; });
