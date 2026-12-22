const assert = require('node:assert/strict');
const { generateKeyPairSync, randomUUID, createHash, sign } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const root = process.cwd() + '/packages/brain/';
const hash = value => createHash('sha256').update(value).digest('hex');

(async () => {
  const { issueDirectCli } = await import(root + 'scripts/fleet-worker/poteto-qa-direct.mjs');
  const { readIndependentE2E } = await import(root + 'src/lib/poteto-independent-e2e.js');
  const { codingStageReceipt } = await import(root + 'src/routes/__tests__/helpers/coding-pathway-receipt.js');
  const id = randomUUID(), result = codingStageReceipt(id), c = result.ship_candidate;
  const base = 'b'.repeat(40), head = c.head_sha;
  const task = { id, result, task_type: 'dev', executor_kind: 'headed-session', status: 'in_progress',
    claimed_by: c.actor, description: '读取输入长度时按码点计数', payload: { work_kind: 'coding_mutation',
      branch: 'cp-unicode', repo: 'cecelia', headed_manual: 'true', routing_receipt_id: randomUUID(), base_sha: base } };
  const criterion = '补充平面字符计为一个码点';
  const selection = result.coding_pathway_selection, stage = result.coding_pathway_stage_verification;
  selection.acceptance = [criterion];
  stage.evidence[0].criterion = criterion;
  stage.pending_criteria = [];
  const pin = { repo: c.repo, pr: c.pr_number, task_id: id, base, head, run_id: randomUUID(),
    criteria_sha256: hash(JSON.stringify([criterion])) };
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const read = (identity = pin, pending = []) => readIndependentE2E(task, identity, publicKey, pending);
  let writes = 0;
  const host = { actor: 'qa', entry: 'length.cjs', image: 'sha256:' + hash('node'),
    ledger: { readTask: () => task,
      readPullRequest: () => ({ ...pin, state: 'OPEN', merged: false, head_ref: task.payload.branch, base_ref: 'refs/heads/main' }),
      writeProof: ({ independent_e2e }) => {
        writes++;
        result.independent_e2e = independent_e2e;
        return read()?.verdict === 'PASS';
      } },
    runSession: async (request, { compareCli }) => {
      const args = { args: [], stdin: '𠀀' };
      const pair = await compareCli(request, args, ({ revision, operation }) => {
        const expression = revision === base ? 's.length' : 'Array.from(s).length';
        const stdout = execFileSync(process.execPath, ['-e',
          'const s=require("fs").readFileSync(0,"utf8");console.log(' + expression + ')'],
        { encoding: 'utf8', input: operation.stdin });
        return { code: 0, stdout, stderr: '' };
      });
      const passed = pair.evidence.base.stdout.trim() === '2' && pair.evidence.head.stdout.trim() === '1';
      const answer = { verdict: passed ? 'PASS' : 'FAIL', digest: pair.digest,
        checks: [{ criterion, passed, reason: '旧版计两个码元，新版计一个码点' }] };
      const receipt = JSON.stringify(pair);
      const call = { type: 'mcp_tool_call', id: '1', server: 'direct', tool: 'compare_cli', arguments: args };
      const events = [{ type: 'thread.started', thread_id: randomUUID() }, { type: 'turn.started' },
        { type: 'item.started', item: call },
        { type: 'item.completed', item: { ...call, status: 'completed', result: { content: [{ type: 'text', text: receipt }] } } },
        { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } }, { type: 'turn.completed' }];
      return { receipt, stdout: events.map(e => JSON.stringify(e)).join('\n') };
    } };
  await assert.rejects(issueDirectCli(pin, { ...host, actor: c.actor }, privateKey), /self_verification/);
  const changed = { ...host, ledger: { ...host.ledger,
    readPullRequest: () => ({ ...host.ledger.readPullRequest(), head: 'c'.repeat(40) }) } };
  await assert.rejects(issueDirectCli(pin, changed, privateKey), /candidate_changed|pull_changed|pull_request_changed/);
  assert.equal(writes, 0);
  const envelope = await issueDirectCli(pin, host, privateKey);
  assert.equal(writes, 1);
  assert.equal(read().qa_run_id, pin.run_id);
  assert.equal(read({ ...pin, head: base }), null);
  assert.equal(read({ ...pin, base: 'd'.repeat(40) }), null);
  assert.equal(read(pin, ['合并后读回']), null);
  const incomplete = JSON.parse(Buffer.from(envelope.body, 'base64url'));
  delete incomplete.head.output_sha256;
  const bytes = Buffer.from(JSON.stringify(incomplete));
  result.independent_e2e = { body: bytes.toString('base64url'), signature: sign(null, bytes, privateKey).toString('base64url') };
  assert.equal(read(), null);
  result.independent_e2e = envelope;
  const rejected = { exit_code: 88, head, base };
  const prior = { ...task, result: { ...result, coding_pathway_qa_failure: rejected } };
  assert.equal(readIndependentE2E(prior, pin, publicKey), null);
  await assert.rejects(issueDirectCli(pin, { ...host, ledger: { ...host.ledger, readTask: () => prior } }, privateKey), /ineligible/);
  assert.equal(writes, 1);
  assert.equal(read().verdict, 'PASS');
  task.description = '按字节计数';
  assert.equal(read(), null, '原始需求已改变，旧双版本实跑不再证明当前需求');
})().catch(error => { console.error(error); process.exitCode = error.code === 'ERR_ASSERTION' ? 1 : 125; });
