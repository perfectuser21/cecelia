const assert = require('node:assert/strict');
const { generateKeyPairSync, randomUUID, createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const root = process.cwd() + '/packages/brain/';
const worker = root + 'scripts/fleet-worker/';
const hash = value => createHash('sha256').update(value).digest('hex');

(async () => {
  const { directCliProfile } = await import(worker + 'poteto-qa-launch.mjs');
  const { issuePotetoQa } = await import(worker + 'poteto-qa-issuer.mjs');
  const { readIndependentE2E } = await import(root + 'src/lib/poteto-independent-e2e.js');
  const { codingStageReceipt } = await import(root + 'src/routes/__tests__/helpers/coding-pathway-receipt.js');
  const id = randomUUID(), result = codingStageReceipt(id), c = result.ship_candidate;
  const base = 'b'.repeat(40), head = c.head_sha, repo = c.repo;
  const task = { id, result, claimed_by: c.actor, task_type: 'dev', executor_kind: 'headed-session',
    status: 'in_progress', description: '合并重复词后计数', payload: { work_kind: 'coding_mutation',
      repo: 'cecelia', headed_manual: 'true', base_sha: base, branch: 'cp-count', routing_receipt_id: randomUUID() } };
  const selection = result.coding_pathway_selection, stage = result.coding_pathway_stage_verification;
  const acceptance = ['相邻重复词', '间隔重复词', '不重复词'];
  selection.acceptance = acceptance;
  stage.pending_criteria = [];
  stage.evidence = acceptance.map(criterion => ({ ...stage.evidence[0], criterion }));
  const pin = { repo, pr: c.pr_number, task_id: id, base, head, run_id: randomUUID(),
    development_run_id: null, criteria_sha256: hash(JSON.stringify(acceptance)) };
  const manifest = { repo, image: 'sha256:' + hash('node') };
  const driver = directCliProfile(pin, [], () => manifest);
  assert.equal(driver?.image, manifest.image, '普通 PR 应从仓级清单取得实跑驱动，无需逐单 direct_cli');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const runs = [];
  const programs = {
    [base]: 'console.log(require("fs").readFileSync(0,"utf8").split(" ").length)',
    [head]: 'console.log(new Set(require("fs").readFileSync(0,"utf8").split(" ")).size)',
  };
  const runSession = async (request, { compareCli }) => {
    assert.equal(request.description, task.description);
    assert.equal(request.intent, selection.intent);
    const criterion = request.acceptance[0], i = acceptance.indexOf(criterion);
    const args = { entry: 'count.cjs', args: [], stdin: ['a a b','a b a','a b c'][i] };
    const pair = await compareCli(request, args, ({ revision, operation }) => {
      const run = spawnSync(process.execPath, ['-e', programs[revision]], { input: operation.stdin, encoding: 'utf8' });
      if (run.error || run.status !== 0) throw run.error || Error(run.stderr);
      runs.push([revision, operation.stdin]);
      return { code: run.status, stdout: run.stdout, stderr: run.stderr };
    });
    const before = Number(pair.evidence.base.stdout), after = Number(pair.evidence.head.stdout);
    const passed = before === 3 && after === [2, 2, 3][i];
    const receipt = JSON.stringify(pair);
    const call = { type: 'mcp_tool_call', server: 'direct', tool: 'compare_cli', id: '1', arguments: args };
    const answer = { verdict: passed ? 'PASS' : 'FAIL', digest: pair.digest,
      checks: [{ criterion, passed, reason: before + ' → ' + after }] };
    const events = [{ type: 'thread.started', thread_id: randomUUID() }, { type: 'turn.started' },
      { type: 'item.started', item: call },
      { type: 'item.completed', item: { ...call, status: 'completed', result: { content: [{ type: 'text', text: receipt }] } } },
      { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } }, { type: 'turn.completed' }];
    return { receipt, stdout: events.map(e => JSON.stringify(e)).join('\n') };
  };
  await issuePotetoQa({ pin, qaActor: 'qa', stdin: task.description }, {
    readTask: () => task, signingKey: privateKey, directCli: { ...driver, runSession },
    readPullRequest: () => ({ ...pin, state: 'OPEN', merged: false, base_ref: 'refs/heads/main', head_ref: task.payload.branch }),
    runRevision: () => assert.fail('不应回退到草稿路径'),
    writeProof: ({ independent_e2e }) => {
      result.independent_e2e = independent_e2e;
      return readIndependentE2E(task, pin, publicKey)?.qa_run_id === pin.run_id;
    },
  });
  assert.deepEqual(runs, ['a a b','a b a','a b c'].flatMap(input => [[base,input],[head,input]]));
  assert.deepEqual(readIndependentE2E(task, pin, publicKey), { verdict: 'PASS', qa_actor: 'qa',
    qa_run_id: pin.run_id, base, head, pending_criteria: [] });
})().catch(error => { console.error(error); process.exitCode = error.code === 'ERR_ASSERTION' ? 1 : 125; });
