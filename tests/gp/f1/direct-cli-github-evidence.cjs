const assert = require('node:assert/strict');
const { generateKeyPairSync, randomUUID, createHash, sign } = require('node:crypto');
const fs = require('node:fs');
const { execFileSync, spawn } = require('node:child_process');
const root = process.cwd() + '/packages/brain/';
const hash = value => createHash('sha256').update(value).digest('hex');

(async () => {
  const { issuePotetoQa } = await import(root + 'scripts/fleet-worker/poteto-qa-issuer.mjs');
  const { createPotetoQaLedger } = await import(root + 'scripts/fleet-worker/poteto-qa-ledger.mjs');
  const { readIndependentE2E } = await import(root + 'src/lib/poteto-independent-e2e.js');
  const { codingStageReceipt } = await import(root + 'src/routes/__tests__/helpers/coding-pathway-receipt.js');
  const id = randomUUID(), result = codingStageReceipt(id), c = result.ship_candidate;
  const repoDir = fs.mkdtempSync(require('node:os').tmpdir() + '/unicode-');
  const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: repoDir, encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
  git('init', '-q', '--template=', '-b', 'cp-unicode');
  const [base, head] = ['s.length', 'Array.from(s).length'].map(expression => {
    fs.writeFileSync(repoDir + '/length.cjs', 'const s=require("fs").readFileSync(0,"utf8");console.log(' + expression + ')');
    git('add', 'length.cjs');
    git('-c', 'user.name=test', '-c', 'user.email=qa@example.invalid', 'commit', '-qm', expression);
    return git('rev-parse', 'HEAD');
  });
  c.head_sha = result.coding_pathway_stage_verification.head_sha = head;
  const task = { id, result, task_type: 'dev', executor_kind: 'headed-session', status: 'in_progress',
    claimed_by: c.actor, description: '读取输入长度时按码点计数', payload: { work_kind: 'coding_mutation',
      branch: 'cp-unicode', repo: 'cecelia', headed_manual: 'true', routing_receipt_id: randomUUID(), base_sha: base } };
  const criterion = '补充平面字符计为一个码点';
  const selection = result.coding_pathway_selection, stage = result.coding_pathway_stage_verification;
  selection.source_revision = stage.source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
  selection.intent = task.description;
  selection.acceptance = [criterion];
  stage.evidence[0].criterion = criterion;
  stage.pending_criteria = [];
  const pin = { repo: c.repo, pr: c.pr_number, task_id: id, base, head, run_id: randomUUID(),
    development_run_id: null, criteria_sha256: hash(JSON.stringify([criterion])) };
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
    if (u.pathname === '/repos/' + repo) return Response.json({ full_name: repo, default_branch: 'main' });
    return Response.json(u.pathname.endsWith('/git/ref/heads/main')
      ? { ref: 'refs/heads/main', object: { type: 'commit', sha: liveBase } } : pull);
  };
  const pool = { query: async (sql, values) => {
    if (!sql.includes('UPDATE tasks')) return { rows: [{ ...currentTask, canonical_f1_required: false, canonical_f1_route_valid: true }] };
    assert.equal(values[0], id);
    writes++;
    result.independent_e2e = values[3];
    return { rows: [{ independent_e2e: values[3] }] };
  } };
  let currentTask = task;
  app.get('/api/brain/tasks/' + id, (_, res) => res.json(currentTask));
  const prefix = '/api/brain/internal/coding-merge';
  app.use(prefix, express.json(), createCodingMergeGateRouter({ pool, independentPublicKey: publicKey,
    transaction: (db, _, fn) => fn(db), readCandidateImpact: async () => ({ required: false }) }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const brainUrl = 'http://127.0.0.1:' + server.address().port;
    const endpoint = brainUrl + prefix + '/candidate/independent?';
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
    const ledger = createPotetoQaLedger({ brainUrl, brainToken: token, githubToken: process.env.GITHUB_TOKEN,
      fetchFn: (url, opts) => url.origin === brainUrl ? local(url, opts) : globalThis.fetch(url) });
    const directCli = { entry: 'length.cjs', image: 'sha256:' + hash('node'),
      runSession: async (request, { compareCli, prepareDirectCli }) => {
        const args = { args: [], stdin: '𠀀' };
        const pair = await compareCli({ ...request, repoDir }, args, async input => {
          const plan = await prepareDirectCli(input, process.execPath);
          const cwd = fs.mkdtempSync(repoDir + '/archive-');
          const proc = spawn('/bin/sh', plan.argv, { cwd, timeout: 5000, env: { PATH: '/usr/bin:/bin', TMPDIR: cwd } });
          let stdout = '', stderr = '';
          proc.stdout.on('data', chunk => { stdout += chunk; });
          proc.stderr.on('data', chunk => { stderr += chunk; });
          const [[code, signal]] = await Promise.all([once(proc, 'close'), plan.writeArchive(proc.stdin)]);
          if (code !== 0 || signal) throw Error(stderr || '归档入口执行失败');
          return { code, stdout, stderr };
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
    const issue = qaActor => issuePotetoQa({ pin, qaActor, stdin: task.description }, {
      ...ledger, signingKey: privateKey, directCli,
      runRevision: async () => assert.fail('不得启动旧版双会话'),
    });
    await assert.rejects(issue(c.actor), /actor_not_independent/);
    pull.head.sha = 'c'.repeat(40);
    await assert.rejects(issue('qa'), /candidate_changed|pull_changed|pull_request_changed/);
    pull.head.sha = head;
    assert.equal(writes, 0);
    const envelope = await issue('qa');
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
    currentTask = prior;
    await gate('failure');
    await assert.rejects(issue('qa'), /ineligible/);
    assert.deepEqual(prior.result.coding_pathway_qa_failure, rejected);
    currentTask = task;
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
    git('checkout', '-q', '-b', 'main', base);
    git('-c', 'user.name=test', '-c', 'user.email=qa@example.invalid', 'merge', '--no-ff', '-qm', '合并测试分支', head);
    const mergeSha = git('rev-parse', 'refs/heads/main');
    assert.equal(git('rev-parse', mergeSha + '^2'), head);
    assert.equal(git('rev-parse', mergeSha + '^{tree}'), git('rev-parse', head + '^{tree}'));
    const output = execFileSync(process.execPath, ['length.cjs'], { cwd: repoDir, encoding: 'utf8', input: '𠀀' });
    assert.equal(output.trim(), '1');
    const path = repoDir + '/merged.json';
    fs.writeFileSync(path, JSON.stringify({ head, mergeSha, output, qa_run_id: read().qa_run_id }));
    const artifact = { path, sha256: hash(fs.readFileSync(path)) };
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
    fs.rmSync(repoDir, { recursive: true, force: true });
    globalThis.fetch = local;
    server.close();
    server.closeAllConnections();
  }
})().catch(error => { console.error(error); process.exitCode = error.code === 'ERR_ASSERTION' ? 1 : 125; });
