const assert = require('node:assert/strict');
const { generateKeyPairSync, createPublicKey, randomUUID, createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const root = process.cwd() + '/packages/brain/';
const worker = root + 'scripts/fleet-worker/';
const hash = value => createHash('sha256').update(value).digest('hex');

(async () => {
  const policy = require(worker + 'coding-runner.cjs');
  const { createCodingMergeGateRouter } = await import(root + 'src/routes/coding-merge-gate.js');
  const express = require('express');
  const fs = require('node:fs');
  const { once } = require('node:events');
  const { readIndependentE2E } = await import(root + 'src/lib/poteto-independent-e2e.js');
  const { codingStageReceipt } = await import(root + 'src/routes/__tests__/helpers/coding-pathway-receipt.js');
  const scratchRoot = fs.mkdtempSync(require('node:os').tmpdir() + '/qa-');
  // 断网测试环境只替代嵌套 Docker。工具进程自行读取 Git 归档，执行原始入口及参数。
  const preload = scratchRoot + '/container.cjs';
  fs.writeFileSync(preload, String.raw`
const cp = require('node:child_process');
const fs = require('node:fs');
const { promisify } = require('node:util');
const exec = cp.execFile;
const spawn = cp.spawn;
let argv, child, revision;
cp.spawn = (file, args, ...rest) => {
  if (file === '/usr/bin/git' && args[2] === 'archive') revision = args[4];
  return spawn(file, args, ...rest);
};
cp.execFile = (file, args, options, callback) => {
  if (!file.endsWith('/docker')) return exec(file, args, options, callback);
  if (args[0] !== 'start') throw Error(args[0]);
  const cwd = fs.mkdtempSync(__dirname + '/checkout-');
  const env = { PATH: '/usr/bin:/bin', TMPDIR: cwd };
  child = exec('/bin/sh', argv, { ...options, cwd, env }, (error, out, err) => {
    const trace = { revision, stdin: Buffer.from(argv[3], 'base64').toString(), entry: argv[5],
      stdout: out.toString(), stderr: err.toString() };
    fs.appendFileSync(process.argv[2] + '.runs', JSON.stringify(trace) + '\n');
    revision = undefined;
    callback(error, out, err);
  });
  return child;
};
cp.execFile[promisify.custom] = async (file, args, options) => {
  if (!file.endsWith('/docker')) return promisify(exec)(file, args, options);
  switch (args[0]) {
    case 'create':
      const entrypoint = args.indexOf('--entrypoint=/bin/sh');
      if (entrypoint < 0) throw Error('缺少归档入口');
      argv = args.slice(entrypoint + 2);
      if (argv[4] !== '/usr/local/bin/node') throw Error('未知运行时');
      if (process.argv[3] === '--host-ledger') argv[4] = process.execPath;
      return { stdout: 'a'.repeat(64) };
    case 'inspect':
      return { stdout: JSON.stringify({ Status: 'exited', ExitCode: child.exitCode }) };
    case 'rm': return;
    default: throw Error(args[0]);
  }
};
require('node:module').syncBuiltinESMExports();
`);
  const unrelatedKey = generateKeyPairSync('ed25519').publicKey;
  const legacyCase = { id: 'prior-case', criterion: '历史判据', argv: ['node', '/poteto-qa-case'],
    fixture: '/fixtures/prior.cjs', fixture_sha256: hash('prior') };
  function protectedRuntime() {
    const launcher = policy.loadCodingLauncher('/trusted/launcher.json', { requireRelease: true });
    if (!launcher) throw Error('缺少受保护测试启动器');
    fs.mkdirSync('/tmp/auth', { mode: 0o700 });
    fs.mkdirSync('/tmp/scratch', { mode: 0o700 });
    fs.writeFileSync('/tmp/auth/auth.json', JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: randomUUID() }),
      { mode: 0o600 });
    return { launcher, publicKey: createPublicKey(fs.readFileSync('/trusted/public')),
      token: fs.readFileSync('/trusted/token', 'utf8'),
      manifest: JSON.parse(fs.readFileSync('/trusted/probe/poteto-qa-cases.json')) };
  }
  const repoDir = fs.mkdtempSync(scratchRoot + '/repo-');
  const host = process.argv[2] === '--host-ledger'
    ? (await import(root + '../../tests/gp/f1/helpers/direct-cli-host.mjs')).createHost({ repoDir, scratchRoot, legacyCase })
    : null;
  const { launcher, publicKey, token, manifest } = host ?? protectedRuntime();
  const git = (...args) => execFileSync('/usr/bin/git', ['-C', repoDir, ...args], {
    encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
  git('init', '-q', '--template=', '-b', 'cp-count');
  function commit(expression) {
    fs.writeFileSync(repoDir + '/count.cjs',
      'const lines=JSON.parse(require("node:fs").readFileSync(0,"utf8"));' +
      'console.log(JSON.stringify(lines.map(line=>{const words=line.split(" ");return ' + expression + '})))');
    git('add', 'count.cjs');
    git('-c', 'user.name=fixture', '-c', 'user.email=qa@example.invalid', 'commit', '-qm', expression);
    return git('rev-parse', 'HEAD');
  }
  const base = commit('words.length'), head = commit('new Set(words).size');
  fs.writeFileSync(repoDir + '/count.cjs', 'throw Error("不得执行未提交文件")');
  const samples = ['a a b', 'a b a', 'a b c'];
  const expected = [2, 2, 3];
  async function exercise(batches) {
    const id = randomUUID(), result = codingStageReceipt(id), c = result.ship_candidate;
    const repo = c.repo;
    c.head_sha = result.coding_pathway_stage_verification.head_sha = head;
    const task = { id, result, claimed_by: c.actor, task_type: 'dev', executor_kind: 'headed-session',
      status: 'in_progress', description: '合并重复词后计数', payload: { work_kind: 'coding_mutation',
        repo: 'cecelia', headed_manual: 'true', base_sha: base, branch: 'cp-count', routing_receipt_id: randomUUID() } };
    const selection = result.coding_pathway_selection, stage = result.coding_pathway_stage_verification;
    selection.source_revision = stage.source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
    const acceptance = ['相邻重复词', '间隔重复词', '不重复词'];
    selection.intent = task.description;
    selection.acceptance = acceptance;
    stage.pending_criteria = [];
    stage.evidence = acceptance.map(criterion => ({ ...stage.evidence[0], criterion }));
    const { directory } = await import(root + 'src/execution-directory/directory.js');
    const { createFleetWorkerServer } = require(worker + 'fleet-worker.cjs');
    const machine = 'us-mac-m4';
    const bridge = process.env.KERNEL_FLEET_BRIDGE_TOKEN = randomUUID();
    let node, pin, evaluationError;
    const stateRoot = scratchRoot + '/state';
    const runs = [];
    const outputs = [], inputs = [];
    let covered = 0, writes = 0;
    const evaluateArchivePair = async request => {
      assert.equal(request.entry, undefined);
      assert.equal(request.description, task.description);
      assert.equal(request.intent, selection.intent);
      assert.deepEqual(request.acceptance, acceptance.slice(covered));
      const count = batches[inputs.length];
      assert.ok(count > 0 && count <= request.acceptance.length);
      const stdin = JSON.stringify(samples.slice(covered, covered + count));
      const args = { entry: 'count.cjs', args: [], stdin };
      inputs.push(stdin);
      const file = scratchRoot + '/' + randomUUID();
      fs.writeFileSync(file, JSON.stringify(request));
      const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'compare_cli', arguments: args } };
      const callTool = () => JSON.parse(execFileSync(process.execPath,
        ['-r', preload, worker + 'poteto-qa-direct-tool.mjs', file, ...(host ? ['--host-ledger'] : [])],
        { input: JSON.stringify(rpc) + '\n', timeout: 5000 }));
      const reply = callTool();
      assert.equal(reply.id, rpc.id);
      assert.ok(reply.result && !reply.result.isError, 'compare_cli 调用失败');
      const output = file + '.receipt';
      assert.ok(fs.existsSync(output), '工具未写入回执');
      assert.equal(fs.statSync(output).mode & 0o777, 0o600);
      const receipt = fs.readFileSync(output, 'utf8');
      assert.equal(reply.result.content[0].text, receipt);
      const pair = JSON.parse(receipt);
      assert.deepEqual(pair.evidence.operation, args);
      assert.equal(pair.digest, hash(JSON.stringify(pair.evidence)));
      const traces = fs.readFileSync(file + '.runs', 'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(traces.length, 2);
      for (const [i, side] of [pair.evidence.base, pair.evidence.head].entries()) {
        const trace = traces[i];
        assert.deepEqual(trace, { revision: side.revision, stdin, entry: './count.cjs',
          stdout: side.stdout, stderr: side.stderr });
        assert.equal(side.code, 0);
        runs.push([trace.revision, trace.stdin]);
        outputs.push(hash(JSON.stringify([trace.stdout, trace.stderr])));
      }
      if (!covered && batches.length === 1) {
        assert.equal(callTool().result.isError, true, '已有回执必须拒绝重复写入');
        assert.equal(fs.readFileSync(output, 'utf8'), receipt);
      }
      const before = JSON.parse(pair.evidence.base.stdout), after = JSON.parse(pair.evidence.head.stdout);
      assert.deepEqual(before, Array(count).fill(3));
      assert.deepEqual(after, expected.slice(covered, covered + count));
      const checks = request.acceptance.slice(0, count).map((criterion, i) => ({
        criterion, passed: before[i] === 3 && after[i] === expected[covered + i], reason: before[i] + ' → ' + after[i],
      }));
      covered += count;
      const call = { type: 'mcp_tool_call', server: 'direct', tool: 'compare_cli', id: '1', arguments: args };
      const answer = { verdict: checks.every(check => check.passed) ? 'PASS' : 'FAIL', digest: pair.digest, checks };
      const events = [{ type: 'thread.started', thread_id: randomUUID() }, { type: 'turn.started' },
        { type: 'item.started', item: call },
        { type: 'item.completed', item: { ...call, status: 'completed', result: reply.result } },
        { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } }, { type: 'turn.completed' }];
      return { receipt, stdout: events.map(e => JSON.stringify(e)).join('\n') };
    };
    const localFetch = globalThis.fetch;
    process.env.CECELIA_INTERNAL_TOKEN = token;
    process.env.GITHUB_TOKEN = randomUUID();
    const pr = c.pr_number, branch = task.payload.branch;
    function githubFixture(pathname) {
      if (pathname === '/repos/' + repo) return { full_name: repo, default_branch: 'main' };
      if (pathname === '/repos/' + repo + '/git/ref/heads/main') {
        return { ref: 'refs/heads/main', object: { type: 'commit', sha: base } };
      }
      if (pathname !== '/repos/' + repo + '/pulls/' + pr) return null;
      return { number: pr, html_url: c.pr_url, state: 'open', draft: false, merged: false,
        head: { sha: head, ref: branch, repo: { full_name: repo } },
        base: { sha: base, ref: 'main', repo: { full_name: repo, default_branch: 'main' } } };
    }
    globalThis.fetch = async (url, options) => {
      const { hostname, pathname } = new URL(url);
      if (hostname === '127.0.0.1') return localFetch(url, options);
      assert.equal(hostname, 'api.github.com');
      const fixture = githubFixture(pathname);
      assert.ok(fixture, '未知的 GitHub 测试路径');
      return Response.json(fixture);
    };
    const grant = { id: 'qa-grant', state: 'active', surface: 'harness', provider: 'codex',
      account_id: 'team6', profile_id: 'managed-coding', repo_scope: [repo] };
    task.payload.change_kind = 'capability_change';
    const route = { id: task.payload.routing_receipt_id, task_id: id, repo: task.payload.repo,
      work_kind: 'coding_mutation', canonical_task_type: 'dev', pipeline: 'headed_development',
      change_kind: task.payload.change_kind, orchestrator: 'headed-session', router_version: 'work-router-v1',
      impact_contract_required: true, map_scope_validation_version: 'active-business-node-v1',
      evidence: { base_sha: base, branch } };
    const pool = { query: async (sql, params) => {
      if (sql.includes('FROM execution_nodes')) return { rows: [node] };
      if (sql.includes('FROM execution_grants')) return { rows: [grant] };
      if (sql.includes('FROM work_routing_receipts') && !sql.includes('FROM tasks')) return { rows: [route] };
      if (sql.includes('UPDATE tasks')) {
        assert.equal(params[0], id);
        assert.ok(sql.includes('independent_e2e'));
        assert.equal(covered, acceptance.length);
        writes++;
        assert.deepEqual(params[2], result);
        result.independent_e2e = params[3];
        return { rows: [{ independent_e2e: params[3] }] };
      }
      return { rows: [{ ...task, canonical_f1_required: false, canonical_f1_route_valid: true }] };
    } };
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => directory.withSnapshot({
      version: 'fixture', nodes: [node], expiresAt: Date.now() + 30000 }, next));
    app.get('/api/brain/tasks/' + id, (req, res) => res.json(task));
    app.use('/github', (req, res) => {
      const fixture = githubFixture(req.path);
      if (!fixture || req.method !== 'GET') return res.sendStatus(404);
      res.json(fixture);
    });
    app.get('/input', (req, res) => res.json({ repoDir, legacyCase }));
    app.post('/evaluate', async (req, res) => {
      try {
        assert.ok(req.body.context.paths.includes('count.cjs'));
        res.json(await evaluateArchivePair(req.body));
      } catch (error) {
        evaluationError = error;
        res.sendStatus(500);
      }
    });
    const prefix = '/api/brain/internal/coding-merge';
    app.use(prefix, createCodingMergeGateRouter({ pool, independentPublicKey: publicKey,
      transaction: (db, _id, fn) => fn(db), readCandidateImpact: async () => ({ required: false }) }));
    const server = app.listen(host ? 0 : 8181, '127.0.0.1');
    const runner = host
      ? host.createRunner({ task, evaluate: evaluateArchivePair, brainUrl: () => 'http://127.0.0.1:' + server.address().port })
      : policy.createCodingRunner({ stateRoot, ...launcher });
    const fleet = createFleetWorkerServer({ machineId: machine, attemptToken: bridge, potetoQaRunner: runner });
    try {
      await once(server, 'listening');
      fleet.listen(0, '127.0.0.1');
      await once(fleet, 'listening');
      node = { id: 'worker-version', canonical_id: machine, state: 'active', machine_status: 'active',
        endpoints: { worker: 'http://127.0.0.1:' + fleet.address().port }, grants: [grant] };
      const brainUrl = 'http://127.0.0.1:' + server.address().port;
      const start = await localFetch(brainUrl + prefix + '/candidate/independent/start?' +
        new URLSearchParams({ task_id: id, repo, pr, head, base }),
        { method: 'POST', headers: { Connection: 'close', Authorization: 'Bearer ' + token } });
      const launched = await start.json();
      assert.equal(start.status, 202, JSON.stringify(launched));
      pin = { repo, pr, task_id: id, base, head, run_id: launched.run_id,
        development_run_id: null, criteria_sha256: hash(JSON.stringify(acceptance)) };
      const request = host ? await runner.readRequest()
        : JSON.parse(fs.readFileSync(stateRoot + '/' + id + '/' + pin.run_id + '/request.json'));
      const { request_nonce, machine_id, ...identity } = request;
      assert.equal(machine_id, machine);
      assert.ok(request_nonce);
      assert.equal(Object.hasOwn(request, 'direct_cli'), false);
      assert.equal(request.phase, undefined);
      assert.deepEqual(identity, pin);
      if (!host) {
        let state = runner.inspect(request);
        const deadline = Date.now() + 20000;
        while (state.status !== 'exited' && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 50));
          state = runner.inspect(request);
        }
        if (evaluationError) throw evaluationError;
        if (state.status !== 'exited' || state.signal || ![0, 13, 78].includes(state.exit_code)) {
          throw Error('启动环境异常 ' + JSON.stringify(state));
        }
        assert.equal(state.exit_code, 0, '普通验收必须完成双版实跑并签发');
      }
      assert.equal(writes, 1);
      const envelope = result.independent_e2e;
      const claims = JSON.parse(Buffer.from(envelope.body, 'base64url'));
      assert.equal(claims.description_sha256, hash(task.description));
      assert.deepEqual(claims.checks.map(check => check.criterion_sha256), acceptance.map(hash));
      const comparisons = claims.comparisons ?? [claims];
      assert.deepEqual(comparisons.map(row => row.count), batches);
      assert.deepEqual(comparisons.flatMap((row, i) => {
        const operation = { entry: 'count.cjs', args: [], stdin: inputs[i] };
        assert.equal(row.base.input_sha256, hash(JSON.stringify([operation, manifest.image])));
        assert.equal(row.base.input_sha256, row.head.input_sha256);
        assert.equal(row.base.revision, base);
        assert.equal(row.head.revision, head);
        return [row.base.output_sha256, row.head.output_sha256];
      }), outputs);
      const response = await localFetch(brainUrl + prefix + '/candidate/independent?' +
        new URLSearchParams({ repo, pr, head, base }), { headers: { Connection: 'close', Authorization: 'Bearer ' + token } });
      const saved = await response.json();
      assert.equal(response.status, 200, JSON.stringify(saved));
      assert.equal(saved.independent.qa_run_id, pin.run_id);
      assert.equal(saved.independent.verdict, 'PASS');
    } finally {
      fleet.close();
      fleet.closeAllConnections();
      server.close();
      server.closeAllConnections();
      globalThis.fetch = localFetch;
    }
    assert.deepEqual(inputs.flatMap(input => JSON.parse(input)), samples);
    assert.deepEqual(runs, inputs.flatMap(input => [[base,input],[head,input]]));
    assert.equal(readIndependentE2E(task, pin, unrelatedKey), null);
    assert.deepEqual(readIndependentE2E(task, pin, publicKey), { verdict: 'PASS', qa_actor: 'qa',
      qa_run_id: pin.run_id, base, head, pending_criteria: [] });
  }
  try {
    for (const batches of [[3], [1, 2], [1, 1, 1]]) await exercise(batches);
  } finally {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = error.code === 'ERR_ASSERTION' ? 1 : 125; });
