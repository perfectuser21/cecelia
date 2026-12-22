const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const root = process.cwd() + '/packages/brain/';
const contract = require(root + 'scripts/fleet-worker/qa-author-contract.cjs');

(async () => {
  const { directory } = await import(root + 'src/execution-directory/directory.js');
  const { createRegisteredCodingQaJob } = await import(root + 'src/lib/registered-coding-qa.js');
  const { codingStageReceipt } = await import(root + 'src/routes/__tests__/helpers/coding-pathway-receipt.js');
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
    const rejected = { ...receipt, pr: c.pr_number, base, head, code: 'CODING_MERGE_INDEPENDENT_CASE_MISSING' };
    result.coding_pathway_qa_failure = structuredClone(rejected);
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
    const pool = { query: async () => ({ rows: [task] }) };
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
