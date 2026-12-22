// 断网双快照测试。仅依赖 Node 和快照中的公共入口，工作目录为仓库根。
const assert = require('node:assert/strict');
const { randomUUID, createHash, generateKeyPairSync } = require('node:crypto');
const hash = (x) => createHash('sha256').update(x).digest('hex');
const root = process.cwd() + '/packages/brain/scripts/fleet-worker/';
const contract = require(root + 'qa-author-contract.cjs');
const { codingStageReceipt } = require(
  process.cwd() + '/packages/brain/src/routes/__tests__/helpers/coding-pathway-receipt.js',
);
(async () => {
  const { authorMissingCases } = await import(root + 'poteto-qa-author.mjs');
  const { readReviewedEnvelope, proposedCase } = await import(root + 'poteto-qa-registrar.mjs');
  const id = randomUUID(),
    result = codingStageReceipt(id),
    repo = 'perfectuser21/cecelia',
    base = 'b'.repeat(40);
  const c = result.ship_candidate,
    stage = result.coding_pathway_stage_verification;
  const criterion = '读取配置状态';
  c.repo = repo;
  c.pr_url = stage.pr_url = 'https://github.com/' + repo + '/pull/' + c.pr_number;
  stage.evidence[0].criterion = criterion;
  stage.pending_criteria = [];
  result.coding_pathway_selection.acceptance = [criterion];
  const task = {
    id,
    task_type: 'dev',
    executor_kind: 'headed-session',
    status: 'in_progress',
    claimed_by: c.actor,
    result,
    payload: {
      repo: 'cecelia',
      work_kind: 'coding_mutation',
      headed_manual: 'true',
      routing_receipt_id: randomUUID(),
      base_sha: base,
      branch: 'cp-isolated-check',
    },
  };
  result.coding_pathway_qa_failure = {
    code: 'CODING_MERGE_INDEPENDENT_CASE_MISSING',
    exit_code: 78,
    repo,
    base,
    head: c.head_sha,
    pr: c.pr_number,
    development_run_id: null,
    run_id: randomUUID(),
    criteria_sha256: contract.criteriaDigest([criterion]),
  };
  const binding = contract.authorBinding(task);
  const child = {
    id: binding.author_task_id,
    parent_task_id: id,
    status: 'in_progress',
    claimed_by: contract.OWNER,
    task_type: 'codex_test_gen',
    executor_kind: 'external-worker',
    payload: { registered_qa_author: binding },
  };
  const { criteria, ...wire } = binding;
  const pin = { ...wire, phase: 'case-author', run_id: contract.authorRunId(task, binding, 0) };
  const ledger = {
    readTask: (k) => (k === id ? task : child),
    readPullRequest: () => ({
      repo,
      pr: c.pr_number,
      base,
      head: c.head_sha,
      changed_files: 1,
      state: 'OPEN',
      merged: false,
      base_ref: 'refs/heads/main',
      head_ref: task.payload.branch,
    }),
    readGitHub: () => [{ filename: 'data.json', patch: 'state ready' }],
  };
  const detail = { gap: '缺少读取后的检查', expected_output: '状态就绪' },
    calls = [],
    events = [];
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  let saved, signed;
  const runJudge = (prompt, _, role) => {
    const i = JSON.parse(prompt);
    calls.push(i.review_detail);
    let answer;
    if (role === 'case-review')
      answer = {
        approved: !!i.revised_target,
        proposals_sha256: i.proposals_sha256,
        feedback: i.revised_target
          ? null
          : { ...i.targets[0], kind: 'repairable', reason: 'incomplete_coverage', detail },
      };
    else if (role === 'case-material') {
      const { criterion_sha256, previous_proposal_sha256, proposal_sha256, reason } = i;
      answer = {
        criterion_sha256,
        previous_proposal_sha256,
        proposal_sha256,
        reason,
        material_change: true,
      };
    } else
      answer = {
        proposals: [
          {
            criterion,
            assertion: {
              kind: 'json_scalar',
              path: 'data.json',
              pointer: ['state'],
              equals: i.previous_proposals ? 'ready' : 'draft',
            },
          },
        ],
      };
    return {
      stdin_sha256: hash(prompt),
      stdout: [
        { type: 'thread.started', thread_id: randomUUID() },
        { type: 'turn.started' },
        { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } },
        { type: 'turn.completed' },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n'),
    };
  };
  const res = await authorMissingCases(pin, {
    ledger,
    runJudge,
    reviewKey: privateKey,
    recordFeedback: (_, e) => events.push(e),
    readCase: () => saved ?? null,
    lookupRepo: () => ({ repo, image: 'sha256:' + 'c'.repeat(64) }),
    register: (envelope) => {
      signed = readReviewedEnvelope(envelope, publicKey);
      saved = proposedCase(signed, signed.proposals[0]).registration;
      return {
        status: 'registered',
        head: pin.head,
        author_task_id: pin.author_task_id,
        criteria_sha256: binding.criteria_sha256,
        registrations: [{ criterion, case_id: saved.case_id, case_pin: saved.case_pin }],
      };
    },
  });
  assert.equal(res.status, 'registered');
  for (const value of Object.values(detail)) assert(!JSON.stringify([signed, events]).includes(value));
  assert.deepEqual(
    events.map((e) => e.kind),
    ['repairable', 'approved'],
  );
  assert.deepEqual(calls, [undefined, undefined, detail, detail, undefined]);
})().catch((e) => {
  console.error(e);
  process.exitCode = e.code === 'ERR_ASSERTION' ? 1 : 125;
});
