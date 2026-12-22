const assert = require('node:assert/strict');
const { generateKeyPairSync, randomUUID, createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const root = process.cwd() + '/packages/brain/';
const worker = root + 'scripts/fleet-worker/';
const hash = value => createHash('sha256').update(value).digest('hex');

(async () => {
  const { directCliProfile } = await import(worker + 'poteto-qa-launch.mjs');
  const { runManagedPotetoQa } = await import(worker + 'poteto-qa-ledger.mjs');
  const { createCodingMergeGateRouter } = await import(root + 'src/routes/coding-merge-gate.js');
  const express = require('express');
  const fs = require('node:fs');
  const { once } = require('node:events');
  const { readIndependentE2E } = await import(root + 'src/lib/poteto-independent-e2e.js');
  const { codingStageReceipt } = await import(root + 'src/routes/__tests__/helpers/coding-pathway-receipt.js');
  const id = randomUUID(), result = codingStageReceipt(id), c = result.ship_candidate;
  const base = 'b'.repeat(40), head = c.head_sha, repo = c.repo;
  const task = { id, result, claimed_by: c.actor, task_type: 'dev', executor_kind: 'headed-session',
    status: 'in_progress', description: '合并重复词后计数', payload: { work_kind: 'coding_mutation',
      repo: 'cecelia', headed_manual: 'true', base_sha: base, branch: 'cp-count', routing_receipt_id: randomUUID() } };
  const selection = result.coding_pathway_selection, stage = result.coding_pathway_stage_verification;
  selection.source_revision = stage.source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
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
  const localFetch = globalThis.fetch;
  const token = process.env.CECELIA_INTERNAL_TOKEN = randomUUID();
  process.env.GITHUB_TOKEN = randomUUID();
  const pr = c.pr_number, branch = task.payload.branch;
  globalThis.fetch = async url => {
    const { hostname, pathname } = new URL(url);
    assert.equal(hostname, 'api.github.com');
    if (pathname === '/repos/' + repo) return Response.json({ full_name: repo, default_branch: 'main' });
    if (pathname === '/repos/' + repo + '/git/ref/heads/main') {
      return Response.json({ ref: 'refs/heads/main', object: { type: 'commit', sha: base } });
    }
    assert.equal(pathname, '/repos/' + repo + '/pulls/' + pr);
    return Response.json({ number: pr, html_url: c.pr_url, state: 'open', draft: false, merged: false,
      head: { sha: head, ref: branch, repo: { full_name: repo } },
      base: { sha: base, ref: 'main', repo: { full_name: repo, default_branch: 'main' } } });
  };
  const pool = { query: async (sql, params) => {
    if (sql.includes('UPDATE tasks')) {
      assert.equal(params[0], id);
      assert.deepEqual(params[2], result);
      result.independent_e2e = params[3];
      return { rows: [{ independent_e2e: params[3] }] };
    }
    return { rows: [{ ...task, canonical_f1_required: false, canonical_f1_route_valid: true }] };
  } };
  const app = express();
  app.use(express.json());
  app.get('/api/brain/tasks/' + id, (req, res) => res.json(task));
  const prefix = '/api/brain/internal/coding-merge';
  app.use(prefix, createCodingMergeGateRouter({ pool, independentPublicKey: publicKey,
    transaction: (db, _id, fn) => fn(db), readCandidateImpact: async () => ({ required: false }) }));
  const scratchRoot = fs.mkdtempSync(require('node:os').tmpdir() + '/qa-');
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const brainUrl = 'http://127.0.0.1:' + server.address().port;
    const ledger = { brainUrl, brainToken: token, githubToken: process.env.GITHUB_TOKEN,
      fetchFn: (url, options) => url.origin === brainUrl ? localFetch(url, options) : globalThis.fetch(url) };
    const envelope = await runManagedPotetoQa({ pin, stdin: task.description }, {
      ledger, signingKey: privateKey, directCli: { ...driver, runSession },
      codex: { actor: 'qa', scratchRoot, model: 'offline', codexBin: process.execPath,
        codexAuth: { mode: 'subscription', home: scratchRoot },
        readIsolatedEvidence: async () => assert.fail('不应回退到草稿路径') },
    });
    assert.deepEqual(result.independent_e2e, envelope);
    const response = await localFetch(brainUrl + prefix + '/candidate/independent?' +
      new URLSearchParams({ repo, pr, head, base }), { headers: { Authorization: 'Bearer ' + token } });
    const saved = await response.json();
    assert.equal(response.status, 200, JSON.stringify(saved));
    assert.equal(saved.independent.qa_run_id, pin.run_id);
    assert.equal(saved.independent.verdict, 'PASS');
  } finally {
    server.close();
    server.closeAllConnections();
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
  assert.deepEqual(runs, ['a a b','a b a','a b c'].flatMap(input => [[base,input],[head,input]]));
  assert.deepEqual(readIndependentE2E(task, pin, publicKey), { verdict: 'PASS', qa_actor: 'qa',
    qa_run_id: pin.run_id, base, head, pending_criteria: [] });
})().catch(error => { console.error(error); process.exitCode = error.code === 'ERR_ASSERTION' ? 1 : 125; });
