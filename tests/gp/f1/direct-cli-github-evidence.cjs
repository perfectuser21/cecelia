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
  selection.source_revision = stage.source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
  selection.acceptance = [criterion];
  stage.evidence[0].criterion = criterion;
  stage.pending_criteria = [];
  const pin = { repo: c.repo, pr: c.pr_number, task_id: id, base, head, run_id: randomUUID(),
    criteria_sha256: hash(JSON.stringify([criterion])) };
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const read = (identity = pin, pending = []) => readIndependentE2E(task, identity, publicKey, pending);
  const { checkPotetoMergeCandidate } = await import(process.cwd() + '/scripts/ci/poteto-merge-gate.mjs');
  const { codingPathwayReadbackTerminalStatus, codingPathwayCompletionError } =
    await import(root + 'src/lib/coding-pathway-completion.js');
  const { createCodingMergeGateRouter } = await import(root + 'src/routes/coding-merge-gate.js');
  const { once } = require('node:events');
  const express = require('express');
  const app = express(), local = globalThis.fetch;
  const token = randomUUID(), repo = c.repo;
  process.env.CECELIA_INTERNAL_TOKEN = token;
  process.env.GITHUB_TOKEN = randomUUID();
  const pull = { number: c.pr_number, html_url: c.pr_url, state: 'open', draft: false, merged: false,
    head: { sha: head, ref: task.payload.branch, repo: { full_name: repo } },
    base: { sha: base, ref: 'main', repo: { full_name: repo, default_branch: 'main' } } };
  let liveBase = base, writes = 0;
  globalThis.fetch = async url => {
    const u = new URL(url);
    assert.equal(u.hostname, 'api.github.com');
    return Response.json(u.pathname.endsWith('/git/ref/heads/main')
      ? { ref: 'refs/heads/main', object: { type: 'commit', sha: liveBase } } : pull);
  };
  const pool = { query: async (sql, values) => {
    if (!sql.includes('UPDATE tasks')) return { rows: [{ ...task, canonical_f1_required: false, canonical_f1_route_valid: true }] };
    assert.equal(values[0], id);
    writes++;
    result.independent_e2e = values[3];
    return { rows: [{ independent_e2e: values[3] }] };
  } };
  app.use(express.json(), createCodingMergeGateRouter({ pool, independentPublicKey: publicKey,
    transaction: (db, _, fn) => fn(db), readCandidateImpact: async () => ({ required: false }) }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const endpoint = 'http://127.0.0.1:' + server.address().port + '/candidate/independent?';
    const query = new URLSearchParams({ repo, pr: pin.pr, head, base });
    async function submit(independent_e2e) {
      return local(endpoint + query, { method: 'POST', headers: { 'content-type': 'application/json',
        authorization: 'Bearer ' + token }, body: JSON.stringify({ independent_e2e }) });
    }
    async function gate(expected) {
      const states = [];
      const run = checkPotetoMergeCandidate({ repo, number: pin.pr, githubToken: process.env.GITHUB_TOKEN,
        brainToken: token, independent: true, expectedHead: head, expectedBase: base,
        fetchFn: async (url, init) => {
          const u = new URL(url);
          if (u.pathname.endsWith('/candidate/independent')) return local(endpoint + u.searchParams, init);
          if (init.method === 'POST') {
            assert.equal(u.pathname, '/repos/' + repo + '/statuses/' + head);
            const status = JSON.parse(init.body);
            assert.equal(status.context, 'poteto/independent-e2e-v1');
            states.push(status.state);
            return Response.json({});
          }
          return globalThis.fetch(url);
        } });
      if (expected === 'failure') await assert.rejects(run, /POTETO_MERGE_CANDIDATE_UNVERIFIED/);
      else assert.equal((await run).head, head);
      assert.deepEqual(states, ['pending', expected]);
    }
    await gate('failure');
    const host = { actor: 'qa', entry: 'length.cjs', image: 'sha256:' + hash('node'),
      ledger: { readTask: () => task,
        readPullRequest: () => ({ ...pin, state: 'OPEN', merged: false, head_ref: task.payload.branch, base_ref: 'refs/heads/main' }),
        writeProof: async ({ independent_e2e }) => {
          const response = await submit(independent_e2e);
          const proof = await response.json();
          assert.equal(response.status, 200, JSON.stringify(proof));
          return proof.independent.qa_run_id === pin.run_id;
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
    await gate('success');
    liveBase = 'd'.repeat(40);
    await gate('failure');
    liveBase = base;
    assert.equal(read({ ...pin, head: base }), null);
    assert.equal(read({ ...pin, base: 'd'.repeat(40) }), null);
    assert.equal(read(pin, ['合并后读回']), null);
    const incomplete = JSON.parse(Buffer.from(envelope.body, 'base64url'));
    delete incomplete.head.output_sha256;
    const bytes = Buffer.from(JSON.stringify(incomplete));
    result.independent_e2e = { body: bytes.toString('base64url'), signature: sign(null, bytes, privateKey).toString('base64url') };
    assert.equal(read(), null);
    const invalid = result.independent_e2e;
    await gate('failure');
    result.independent_e2e = envelope;
    assert.equal((await submit(invalid)).status, 409);
    assert.deepEqual(result.independent_e2e, envelope);
    const rejected = { exit_code: 88, head, base };
    const prior = { ...task, result: { ...result, coding_pathway_qa_failure: rejected } };
    assert.equal(readIndependentE2E(prior, pin, publicKey), null);
    await assert.rejects(issueDirectCli(pin, { ...host, ledger: { ...host.ledger, readTask: () => prior } }, privateKey), /ineligible/);
    assert.equal(writes, 1);
    assert.equal(read().verdict, 'PASS');
    const terminal = { ...structuredClone(task), status: 'completed' };
    assert.equal(codingPathwayReadbackTerminalStatus(terminal, id), null);
    const pending = '合并后读回';
    terminal.result.coding_pathway_selection.acceptance.push(pending);
    terminal.result.coding_pathway_stage_verification.pending_criteria = [pending];
    const full = terminal.result.coding_pathway_verification = structuredClone({ ...stage, verdict: 'pass' });
    delete full.pending_criteria;
    assert.equal(codingPathwayReadbackTerminalStatus(terminal, id), null);
    const merged = { ...pull, state: 'closed', merged: true, merge_commit_sha: 'e'.repeat(40) };
    const artifact = { path: '/fixture/merged.json', sha256: hash(JSON.stringify(merged)) };
    full.evidence.push({ criterion: pending, ref: artifact.path, sha256: artifact.sha256 });
    assert.equal(codingPathwayReadbackTerminalStatus(terminal, id), null);
    terminal.result.ship_candidate.evidence.push(artifact);
    assert.equal(codingPathwayCompletionError(terminal, 'completed_no_pr').code, 'CODING_PATHWAY_COMPLETION_STATUS_REQUIRED');
    assert.equal(codingPathwayReadbackTerminalStatus(terminal, id), 'completed');
    terminal.result.coding_pathway_verification.head_sha = base;
    assert.equal(codingPathwayReadbackTerminalStatus(terminal, id), null);
    task.description = '按字节计数';
    assert.equal(read(), null, '原始需求已改变，旧双版本实跑不再证明当前需求');
    await gate('failure');
  } finally {
    globalThis.fetch = local;
    server.close();
    server.closeAllConnections();
  }
})().catch(error => { console.error(error); process.exitCode = error.code === 'ERR_ASSERTION' ? 1 : 125; });
