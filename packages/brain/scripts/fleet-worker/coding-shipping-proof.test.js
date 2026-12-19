import { createHash, createHmac, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { inspectManagedToonflowShipping, inspectManagedWorkspaceShipping } from '../../src/execution-directory/coding-worker.js';
import { directory } from '../../src/execution-directory/directory.js';

const require = createRequire(import.meta.url);
const { createCodingRunner } = require('./coding-runner.cjs');
const { createFleetWorkerServer } = require('./fleet-worker.cjs');
const token = 'isolated-coding-shipping-hmac-fixture';
const start = repo => ({ task_id: randomUUID(), run_id: randomUUID(), request_nonce: randomUUID(),
  machine_id: 'us-mac-m4', account_id: 'team6', repo, branch: 'cp-coding-fixture' });

it.each(['perfectuser21/zenithjoy-toonflow', 'perfectuser21/zenithjoy-workspace'])(
  '%s 只对原任务的实时 Worker 运行与精确候选签发，按 nonce 校验重读', async repo => {
  const root = mkdtempSync(join(tmpdir(), 'coding-shipping-proof-'));
  const launcher = join(root, 'launcher');
  const stateRoot = join(root, 'state');
  const identity = start(repo);
  const candidate = { pr: 197, base: 'a'.repeat(40), head: 'b'.repeat(40) };
  const signedRequest = { ...identity, ...candidate };
  const declaration = { action: 'request_merge', task_id: identity.task_id, run_id: identity.run_id,
    repo: identity.repo, ...candidate };
  // Simulate the trusted launcher publishing the CLI's approved final response while it is alive.
  const finalResponse = join(root, 'approved-final-response');
  writeFileSync(launcher, `#!${process.execPath}\nconst fs = require('node:fs'), path = require('node:path');
const input = ${JSON.stringify(finalResponse)};
const destination = path.join(path.dirname(process.argv[2]), 'shipping-request.json');
const wait = setInterval(() => {
  if (!fs.existsSync(input)) return;
  clearInterval(wait);
  fs.writeFileSync(destination, fs.readFileSync(input), { mode: 0o600, flag: 'wx' });
  setInterval(() => {}, 5000);
}, 10);\n`, { mode: 0o500 });
  const runner = createCodingRunner({ stateRoot, launcher,
    launcherSha256: createHash('sha256').update(readFileSync(launcher)).digest('hex') });
  const server = createFleetWorkerServer({ attemptToken: token, machineId: identity.machine_id, codingRunner: runner });
  const path = join(stateRoot, identity.task_id, identity.run_id);
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const call = (body, auth = token) => fetch(`http://127.0.0.1:${server.address().port}/coding/runs/shipping`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer ' + auth } : {}) },
      body: JSON.stringify(body),
    });
    expect(await runner.start(identity)).toMatchObject({ status: 'accepted' });
    for (let i = 0; i < 80 && runner.inspect(identity).status !== 'running'; ++i) await delay(15);
    expect(runner.inspect(identity).status).toBe('running');
    expect((await call(signedRequest, null)).status).toBe(401);
    expect((await call(signedRequest)).status).toBe(409);

    writeFileSync(finalResponse, JSON.stringify(declaration), { mode: 0o600, flag: 'wx' });
    for (let i = 0; i < 80 && !existsSync(join(path, 'shipping-request.json')); ++i) await delay(15);
    const result = await call(signedRequest);
    expect(result.status).toBe(200);
    const { receipt, signature } = await result.json();
    expect(receipt).toEqual({ schema_version: 'fleet-coding-shipping/v1', ...signedRequest, status: 'requested' });
    expect(signature).toBe(createHmac('sha256', token).update(JSON.stringify(receipt)).digest('hex'));

    expect(await (await call(signedRequest)).json()).toEqual({ receipt, signature });
    for (const mismatched of [{ task_id: randomUUID() }, { run_id: randomUUID() }, { head: 'c'.repeat(40) },
      { base: 'd'.repeat(40) }, { pr: 198 }, { branch: 'cp-other-branch' }]) {
      expect((await call({ ...signedRequest, ...mismatched })).status).toBe(409);
    }
    expect((await (await call({ ...signedRequest, request_nonce: randomUUID() })).json()).signature).not.toBe(signature);
    const grant = { id: 'fixture-grant', state: 'active', surface: 'harness', provider: 'codex',
      account_id: 'team6', profile_id: repo.endsWith('/zenithjoy-toonflow') ? 'managed-coding-toonflow' : 'managed-coding-workspace', repo_scope: [repo] };
    const node = { id: 'fixture-node', canonical_id: identity.machine_id, state: 'active', machine_status: 'active',
      endpoints: { worker: `http://127.0.0.1:${server.address().port}` }, grants: [grant] };
    const task = { id: identity.task_id, status: 'in_progress', task_type: 'codex_dev', executor_kind: 'external-worker',
      claimed_by: 'fixture-coder', payload: { repo: repo.split('/')[1], base_repo: repo, branch: identity.branch,
        base_ref: repo.endsWith('/zenithjoy-toonflow') ? 'refs/heads/master' : 'refs/heads/main',
        base_sha: candidate.base, current_run_id: identity.run_id,
        map_scope: repo.endsWith('/zenithjoy-toonflow') ? ['toonflow_managed_coding'] : ['skill_acceptance'] },
      result: { ship_candidate: { task_id: identity.task_id, repo: identity.repo, pr_number: candidate.pr,
        head_sha: candidate.head, actor: 'fixture-coder' } } };
    const route = { repo: task.payload.repo, payload_repo: task.payload.repo, payload_base_sha: candidate.base,
      payload_base_repo: identity.repo, payload_base_ref: task.payload.base_ref, payload_branch: identity.branch,
      map_scope: task.payload.map_scope, receipt_id: 'fixture-route', payload_receipt_id: 'fixture-route',
      pipeline: 'agent_development', impact_contract_required: false,
      evidence: { base_sha: candidate.base, base_ref: task.payload.base_ref, branch: identity.branch } };
    const pool = { query: async (sql) => ({ rows: sql.includes('FROM execution_nodes') ? [node]
      : sql.includes('FROM execution_grants') ? [grant] : sql.includes('FROM tasks t LEFT JOIN LATERAL') ? [route] : [] }) };
    await directory.withSnapshot({ version: 'fixture', nodes: [node], expiresAt: Date.now() + 30000 }, async () => {
      const inspectShipping = repo.endsWith('/zenithjoy-toonflow') ? inspectManagedToonflowShipping : inspectManagedWorkspaceShipping;
      const trusted = await inspectShipping({ pool, task, token });
      expect(trusted).toMatchObject({ ...candidate, task_id: identity.task_id, run_id: identity.run_id, status: 'requested' });
      await expect(inspectShipping({ pool, task, token,
        fetchFn: async () => Response.json({ receipt, signature }) })).rejects.toThrow('coding_worker_receipt_unconfirmed');
    });
    const { supervisor_pid } = JSON.parse(readFileSync(join(path, 'submitted.json'), 'utf8'));
    process.kill(-supervisor_pid, 'SIGTERM');
    for (let i = 0; i < 80 && runner.inspect(identity).status !== 'exited'; ++i) await delay(15);
    expect((await call(signedRequest)).status).toBe(409);
  } finally {
    try {
      const { supervisor_pid } = JSON.parse(readFileSync(join(path, 'submitted.json'), 'utf8'));
      process.kill(-supervisor_pid, 'SIGTERM');
    } catch { /* fixture already exited */ }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});
