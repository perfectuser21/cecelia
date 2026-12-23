import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { codingStageReceipt } from '../../../packages/brain/src/routes/__tests__/helpers/coding-pathway-receipt.js';
import contract from '../../../packages/brain/scripts/fleet-worker/qa-author-contract.cjs';
import { compareCli } from '../../../packages/brain/scripts/fleet-worker/poteto-qa-direct-tool.mjs';
import { verifyDirectCli } from '../../../packages/brain/scripts/fleet-worker/poteto-qa-direct.mjs';

function fixture() {
  const id = randomUUID();
  const result = codingStageReceipt(id);
  const selection = result.coding_pathway_selection;
  selection.acceptance = selection.acceptance.slice(0, 1);
  result.coding_pathway_stage_verification.pending_criteria = [];
  const candidate = result.ship_candidate;
  const branch = 'cp-1234-test';
  const task = { id, status: 'in_progress', task_type: 'dev', claimed_by: candidate.actor, result,
    executor_kind: 'headed-session', payload: { repo: 'cecelia', branch, work_kind: 'coding_mutation',
      headed_manual: 'true', routing_receipt_id: randomUUID(), base_sha: 'b'.repeat(40) } };
  const pin = { task_id: id, repo: candidate.repo, pr: candidate.pr_number, head: candidate.head_sha,
    base: task.payload.base_sha, criteria_sha256: contract.criteriaDigest(selection.acceptance) };
  const pull = { ...pin, base_ref: 'refs/heads/main', head_ref: branch, state: 'OPEN', merged: false };
  const runs = [];
  const host = { actor: 'codex:qa', entry: 'cli.mjs', image: 'sha256:' + 'c'.repeat(64),
    ledger: { readTask: async () => task, readPullRequest: async () => pull },
    runSession: async request => {
      const args = { ...(f.entry && {entry:f.entry}), args: f.args ?? ['show'], stdin: '用户输入' };
      const pair = await compareCli(request, args, async ({ revision, operation }) => {
        runs.push({ revision, operation });
        return revision === pin.base ? { code: 1, stdout: '', stderr: '旧行为' } : f.output;
      });
      const receipt = JSON.stringify(pair);
      const call = { id: '1', type: 'mcp_tool_call', server: 'direct', tool: 'compare_cli', arguments: args };
      const assessment = { digest: pair.digest, verdict: 'PASS',
        checks: [{ criterion: request.acceptance[0], passed: true, reason: '旧行为变为正常输出' }], ...f.answer };
      const events = [{ type: 'thread.started', thread_id: randomUUID() }, { type: 'turn.started' },
        { type: 'item.started', item: call },
        { type: 'item.completed', item: { ...call, status: 'completed', result: { content: [{ type: 'text', text: receipt }] } } },
        { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(assessment) } },
        { type: 'turn.completed' }];
      f.change?.(events);
      return { stdout: events.map(row => JSON.stringify(row)).join('\n'), receipt };
    } };
  const f = { task, pull, host, pin, runs, output: { code: 0, stdout: '实际输出', stderr: '' },
    run: () => verifyDirectCli(pin, host) };
  return f;
}

it('一名独立验收者直接用相同 CLI 操作得到两版结果，无需用例或审批', async () => {
  const f = fixture();
  const report = await f.run();
  expect(report.verdict).toBe('PASS');
  expect(f.runs.map(run => run.revision)).toEqual([f.pin.base, f.pin.head]);
  expect(f.runs[0].operation).toEqual(f.runs[1].operation);
  expect(report.evidence.base.stderr).toBe('旧行为');
  expect(report.evidence.head.stdout).toBe('实际输出');
  expect(f.task.result).not.toHaveProperty('independent_e2e');
});

it('开发者、已有拒绝、漂移、缺运行或证据不一致不能通过', async () => {
  for (const change of [
    f => { f.host.actor = f.task.claimed_by; },
    f => { f.task.result.coding_pathway_qa_failure = { exit_code: 88 }; },
    f => { f.change = () => { f.pull.head = 'd'.repeat(40); }; },
    f => { f.change = () => { f.pull.base = 'd'.repeat(40); }; },
    f => { f.change = events => events.splice(2, 2); },
    f => { f.change = events => events.splice(1, 0, { type: 'item.started', item: { type: 'tool_call', tool: 'exec' } }); },
    f => { f.change = events => events.splice(1, 0, ...events.splice(2, 2)); },
    f => { f.args = ['--help']; f.output.stdout = 'Usage: cli --help'; },
    f => { f.answer = { digest: 'a'.repeat(64) }; },
    f => { f.answer = { checks: [] }; },
    f => { f.output.stdout = ' '; },
    f => { f.answer = { verdict: 'PASS+NOTES' }; },
  ]) {
    const f = fixture();
    change(f);
    await expect(f.run()).rejects.toThrow();
  }
});

it('保留附注和失败，候选非零即使模型误判也失败', async () => {
  const f = fixture();
  f.answer = { verdict: 'PASS+NOTES', notes: '旧版退出码为 1' };
  await expect(f.run()).resolves.toMatchObject(f.answer);
  f.output.code = 1;
  await expect(f.run()).resolves.toMatchObject({ verdict: 'FAIL' });
  f.output.code = 0;
  f.answer = { verdict: 'FAIL' };
  await expect(f.run()).resolves.toMatchObject(f.answer);
});

import { generateKeyPairSync, sign } from 'node:crypto';
import { readIndependentE2E } from '../../../packages/brain/src/lib/poteto-independent-e2e.js';

async function signedFixture(f) {
  const { issueDirectCli } = await import('../../../packages/brain/scripts/fleet-worker/poteto-qa-direct.mjs');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const read = (pending = [], authority = null) => readIndependentE2E(f.task, f.pin, publicKey, pending, authority);
  const submit = async () => issueDirectCli(f.pin, f.host, privateKey);
  const writeProof = vi.fn(async ({ independent_e2e }) => {
    f.task.result.independent_e2e = independent_e2e;
    return read()?.verdict === 'PASS' || read()?.verdict === 'PASS+NOTES';
  });
  f.host.ledger.writeProof = writeProof;
  const replace = proof => {
    const bytes = Buffer.from(JSON.stringify(proof));
    f.task.result.independent_e2e = { body: bytes.toString('base64url'),
      signature: sign(null, bytes, privateKey).toString('base64url') };
  };
  return { submit, read, writeProof, replace };
}

it('独立实跑经既有验签读回，保留单会话和两版绑定，拒绝错误、缺证及篡改', async () => {
  const f = fixture();
  const { submit, read, writeProof, replace } = await signedFixture(f);
  f.answer = { verdict: 'PASS+NOTES', notes: '仅离线' };
  const envelope = await submit();
  expect(writeProof).toHaveBeenCalledTimes(1);
  expect(read()).toMatchObject({ verdict: 'PASS+NOTES', pending_criteria: [], base: f.pin.base, head: f.pin.head });
  const json = Buffer.from(envelope.body, 'base64url').toString();
  expect(json).not.toContain('用户输入');
  expect(json).not.toContain('实际输出');
  expect(read(['待核实'])).toBeNull();
  expect(read([], { layers: [] })).toBeNull();
  f.task.result.independent_e2e = { ...envelope, body: Buffer.from(json.replace('PASS+NOTES', 'PASS')).toString('base64url') };
  expect(read()).toBeNull();
  for (const change of [
    p => { p.actor = f.task.claimed_by; }, p => { p.verdict = 'FAIL'; },
    p => { p.head.code = 1; }, p => { p.base.revision = f.pin.head; },
    p => { delete p.base.output_sha256; }, p => { p.checks = []; },
    p => { p.head.input_sha256 = '0'.repeat(64); }, p => { delete p.thread_id; },
    p => { p.task_id = randomUUID(); }, p => { p.notes = ''; },
  ]) {
    const p = JSON.parse(json);
    change(p);
    replace(p);
    expect(read()).toBeNull();
  }
  replace(JSON.parse(json));
  f.task.result.coding_pathway_qa_failure = { exit_code: 88 };
  expect(read()).toBeNull();
});

it('失败不提交、回执未确认不返回成功', async () => {
  const failed = fixture();
  failed.output.code = 1;
  const bad = await signedFixture(failed);
  await expect(bad.submit()).rejects.toThrow('direct_qa_failed');
  expect(bad.writeProof).not.toHaveBeenCalled();
  const missing = await signedFixture(fixture());
  missing.writeProof.mockResolvedValue(false);
  await expect(missing.submit()).rejects.toThrow('direct_qa_write_unconfirmed');
});

it('现有独立验收 HTTP 入口能提交并读回本次隔离结果，提交漂移拒绝', async () => {
  const { default: express } = await import('express');
  const { default: request } = await import('supertest');
  const { createCodingMergeGateRouter } = await import('../../../packages/brain/src/routes/coding-merge-gate.js');
  const { issueDirectCli } = await import('../../../packages/brain/scripts/fleet-worker/poteto-qa-direct.mjs');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const { task, pin, host } = fixture();
  const { repo, pr, head, base } = pin;
  const { coding_pathway_selection: selection, coding_pathway_stage_verification: stage } = task.result;
  stage.source_revision = selection.source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
  const row = { ...task, canonical_f1_required: false, canonical_f1_route_valid: true };
  let active = base;
  const token = randomUUID();
  vi.stubEnv('CECELIA_INTERNAL_TOKEN', token);
  vi.stubEnv('GITHUB_TOKEN', randomUUID());
  vi.stubGlobal('fetch', async url => Response.json(String(url).endsWith('/git/ref/heads/main')
    ? { ref: 'refs/heads/main', object: { type: 'commit', sha: active } }
    : { number: pr, html_url: stage.pr_url, state: 'open', draft: false, merged: false,
      head: { sha: head, ref: task.payload.branch, repo: { full_name: repo } }, base: { ref: 'main', sha: pin.base, repo: { full_name: repo, default_branch: 'main' } } }));
  try {
    const pool = { query: async (sql, values) => {
      if (sql.includes('UPDATE tasks')) {
        row.result.independent_e2e = values[3];
        return { rows: [{ independent_e2e: values[3] }] };
      }
      return { rows: [row] };
    } };
    const app = express();
    app.use(express.json(), createCodingMergeGateRouter({ pool, independentPublicKey: publicKey,
      transaction: (db, _id, action) => action(db), readCandidateImpact: async () => ({ required: false }) }));
    const call = method => request(app)[method]('/candidate/independent')
      .query({ repo, pr, head, base: pin.base }).set('Authorization', 'Bearer ' + token);
    host.ledger.writeProof = async ({ independent_e2e }) => {
      const response = await call('post').send({ independent_e2e });
      expect(response.body).toMatchObject({ verdict: 'pass', independent: { verdict: 'PASS' } });
      return response.status === 200;
    };
    await issueDirectCli(pin, host, privateKey);
    expect((await call('get')).body.independent).toMatchObject({ head, base, verdict: 'PASS' });
    row.claimed_by = null;
    expect((await call('get')).status).toBe(409);
    row.claimed_by = task.claimed_by;
    expect((await call('get')).status).toBe(200);
    const old = row.result.independent_e2e;
    active = 'd'.repeat(40);
    expect((await call('get')).status).toBe(409);
    pin.base = active;
    host.ledger.readPullRequest = async () => ({ ...pin, base_ref: 'refs/heads/main',
      head_ref: task.payload.branch, state: 'OPEN', merged: false });
    await issueDirectCli(pin, host, privateKey);
    expect((await call('get')).body.independent).toMatchObject({ head, base: active, verdict: 'PASS' });
    expect((await call('post').send({ independent_e2e: old })).status).toBe(409);
    expect(row.result.independent_e2e).not.toEqual(old);
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

it('普通候选复用仓级驱动，拒绝逐单开关、候选注入及跨仓配置', async () => {
  const { directCliProfile } = await import('../../../packages/brain/scripts/fleet-worker/poteto-qa-launch.mjs');
  const { pin, host } = fixture();
  const driver = { repo: pin.repo, image: host.image };
  for (const candidate of [pin, { ...pin, task_id: randomUUID(), head: '8'.repeat(40) }]) {
    expect(directCliProfile(candidate, [], () => driver)).toEqual(driver);
  }
  expect(directCliProfile(pin, ['合后'], () => driver)).toBeNull();
  for (const profile of [{}, { direct_cli: { ...driver, ...pin } }, { driver: { ...driver, repo: 'other' } }]) {
    expect(() => directCliProfile({ ...pin, driver }, [], () => profile.driver)).toThrow('direct_qa_scope_mismatch');
  }
});

it('按未覆盖判据继续双版本实跑，逐次核验各入口，保留原话和判据绑定', async () => {
  const f = fixture();
  f.task.description = '原始需求';
  const { coding_pathway_selection: selection, coding_pathway_stage_verification: stage } = f.task.result;
  for (const criterion of ['第二项', '第三项']) {
    selection.acceptance.push(criterion);
    stage.evidence.push({ ...stage.evidence[0], criterion });
  }
  f.pin.criteria_sha256 = contract.criteriaDigest(selection.acceptance);
  delete f.host.entry;
  const invoke = f.host.runSession;
  f.host.runSession = async request => {
    expect(request.description).toBe(f.task.description);
    f.entry = 'cli-' + request.acceptance.length + '.mjs';
    return invoke(request);
  };
  const q = await signedFixture(f);
  const envelope = await q.submit();
  expect(q.read()?.verdict).toBe('PASS');
  expect(f.runs.map(r => r.operation.entry)).toEqual(['cli-3.mjs','cli-3.mjs','cli-2.mjs','cli-2.mjs','cli-1.mjs','cli-1.mjs']);
  const proof = JSON.parse(Buffer.from(envelope.body, 'base64url'));
  proof.comparisons.pop();
  q.replace(proof);
  expect(q.read()).toBeNull();
});

it('历史原单使用原有剧本、版本和验收字段也能读回', async () => {
  const f = fixture();
  const { playbook, source_revision, acceptance, ...rest } = f.task.result.coding_pathway_selection;
  f.task.result.coding_pathway_selection = { ...rest, play: playbook, upstream_sha: source_revision, dod: acceptance };
  const q = await signedFixture(f);
  await q.submit();
  expect(q.read()?.verdict).toBe('PASS');
  f.pin.base = f.pull.base = 'd'.repeat(40);
  await q.submit();
  expect(q.read()?.verdict).toBe('PASS');
});

it('直接双版实跑通过原签发接口返回派发的运行编号，禁止覆盖、漂移及失败降级', async () => {
  const { issuePotetoQa } = await import('../../../packages/brain/scripts/fleet-worker/poteto-qa-issuer.mjs');
  for (const mode of ['成功','旧提交失败','已有拒绝','缺编号','未决','权限变化','输入漂移','开发者']) {
    const f = fixture();
    const pin = { ...f.pin, development_run_id: null, run_id: randomUUID() };
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const runRevision = vi.fn(async () => { throw Error('不允许切回旧模式'); });
    const writes = [];
    const deps = { ...f.host.ledger, signingKey: privateKey, runRevision,
      readAuthority: vi.fn(async () => null),
      directCli: { entry: f.host.entry, image: f.host.image, runSession: f.host.runSession },
      writeProof: async ({ independent_e2e }) => {
        f.task.result.independent_e2e = independent_e2e;
        const proof = readIndependentE2E(f.task, pin, publicKey);
        writes.push(proof);
        return proof?.qa_run_id === pin.run_id;
      } };
    const job = { pin, qaActor: f.host.actor, stdin: '验收' };
    if (mode === '旧提交失败') f.task.result.coding_pathway_qa_failure = priorFailure(f, 'e'.repeat(40));
    if (mode === '已有拒绝') f.task.result.coding_pathway_qa_failure = { exit_code: 88 };
    if (mode === '缺编号') delete pin.run_id;
    if (mode === '未决') job.afterMerge = ['待核验'];
    if (mode === '权限变化') deps.readAuthority.mockResolvedValueOnce(null).mockResolvedValue({ digest: 'a'.repeat(64) });
    if (mode === '输入漂移') pin.criteria_sha256 = 'd'.repeat(64);
    if (mode === '开发者') job.qaActor = f.task.claimed_by;
    if (mode === '成功' || mode === '旧提交失败') {
      const envelope = await issuePotetoQa(job, deps);
      expect(envelope).toEqual(f.task.result.independent_e2e);
      expect(writes).toEqual([expect.objectContaining({ qa_run_id: pin.run_id, verdict: 'PASS' })]);
      expect(f.runs).toHaveLength(2);
    } else {
      await expect(issuePotetoQa(job, deps)).rejects.toThrow();
      expect(writes).toEqual([]);
    }
    expect(runRevision).not.toHaveBeenCalled();
  }
});

it('直接签发结果不另造运行编号', async () => {
  const f = fixture();
  f.pin.run_id = randomUUID();
  const q = await signedFixture(f);
  await q.submit();
  expect(q.read().qa_run_id).toBe(f.pin.run_id);
});

it('直接验收仅接受受管 F1 双版全层观测并绑定原单读回', async () => {
  const { issuePotetoQa } = await import('../../../packages/brain/scripts/fleet-worker/poteto-qa-issuer.mjs');
  const { directCliProfile } = await import('../../../packages/brain/scripts/fleet-worker/poteto-qa-launch.mjs');
  const { f1LayerObservation } = await import('../../../packages/brain/src/f1-authority-evidence/evidence.js');
 const authority={schema_version:'f1-authority/v1',digest:'9'.repeat(64),activity_id:'aad25bdb-bdd6-47f4-9a99-e1176e23ac8b',workflow_id:'3c55862e-8507-4e8f-a249-a2db302a0c69',capability_id:'e6f803f2-8c48-4cce-a7a1-5b1bda5e9c29',activity_version_id:randomUUID(),workflow_version_id:randomUUID(),revision:'e'.repeat(40),source_set_sha256:'b'.repeat(64),contract_sha256:'c'.repeat(64),layers:['scripted','unexpected_observation','exploration'].map((layer,i)=>({layer,case_id:`f1.${layer}`,criterion:`F1 ${layer}`,driver_path:`packages/brain/scripts/f1-authority/${layer}.mjs`,content_sha256:String(i+1).repeat(64)}))};
  authority.digest = '3903bf8c139b5f2096464be937f6c2ed3d04aae8dde64b6bcced0f4df250df21';
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  for (const mode of ['通过', '基线缺层', '候选失败', '跨单', '配置漂移', '无探针']) {
    const f = fixture();
    const pin = { ...f.pin, authority_digest: authority.digest, development_run_id: null, run_id: randomUUID() };
    const direct_cli = { ...pin, entry: f.host.entry, image: f.host.image };
    const driver = { repo: pin.repo, image: f.host.image };
    expect(directCliProfile(pin, [], () => driver)).toEqual(driver);
    const readIsolatedEvidence = vi.fn(async request => {
      const base = request.revision === pin.base;
      expect(request.f1_authority).toEqual(authority);
      const observations = request.criteria.map(({ criterion }, i) => {
        const exit = base || (i === 1 && mode === '候选失败') ? 1 : 0;
        const f1_layer = f1LayerObservation(authority, authority.layers[i], request, exit, Buffer.from('result'), Buffer.alloc(0));
        return { criterion, passed: !exit, f1_layer, bytes: Buffer.from(JSON.stringify({ f1_layer })) };
      });
      if (base && mode === '基线缺层') observations.pop();
      return { ...request, observations, task_id: mode === '跨单' ? randomUUID() : request.task_id };
    });
    const writeProof = vi.fn(async ({ independent_e2e }) => {
      f.task.result.independent_e2e = independent_e2e;
      return !!readIndependentE2E(f.task, pin, publicKey, [], authority);
    });
    const readAuthority = vi.fn(async () => structuredClone(authority));
    if (mode === '配置漂移') readAuthority.mockResolvedValueOnce(authority).mockResolvedValue(null);
    const job = issuePotetoQa({ pin, qaActor: f.host.actor, stdin: '验收' }, {
      ...f.host.ledger, signingKey: privateKey, readAuthority, writeProof, runRevision: vi.fn(),
      readIsolatedEvidence: mode === '无探针' ? undefined : readIsolatedEvidence,
      directCli: { ...direct_cli, runSession: f.host.runSession },
    });
    if (mode !== '通过') {
      await expect(job).rejects.toThrow();
      expect(writeProof).not.toHaveBeenCalled();
      continue;
    }
    await job;
    expect(readIsolatedEvidence.mock.calls.map(([r]) => r.revision)).toEqual([pin.base, pin.head]);
    const proof = JSON.parse(Buffer.from(f.task.result.independent_e2e.body, 'base64url'));
    expect(proof.f1_authority.layers).toHaveLength(3);
    expect(proof.f1_base_layers.map(row => row.exit_code)).toEqual([1,1,1]);
    expect(readIndependentE2E(f.task, f.pin, publicKey)).toBeNull();
    expect(readIndependentE2E(f.task, pin, publicKey, [], { ...authority, digest: 'a'.repeat(64) })).toBeNull();
  }
});

it('无头派发由冻结判据计算摘要，仍绑定开发运行和独立运行', async () => {
  const { issuePotetoQa } = await import('../../../packages/brain/scripts/fleet-worker/poteto-qa-issuer.mjs');
  const f = fixture();
  Object.assign(f.task, { task_type: 'codex_dev', executor_kind: 'external-worker' });
  Object.assign(f.task.payload, { mode: 'headless', current_run_id: randomUUID() });
  const { criteria_sha256, ...candidate } = f.pin;
  const pin = { ...candidate, run_id: randomUUID() };
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const result = await issuePotetoQa({ pin, qaActor: f.host.actor, stdin: '验收' }, {
    ...f.host.ledger, signingKey: privateKey, runRevision: vi.fn(), directCli: f.host,
    writeProof: async ({ independent_e2e }) => {
      f.task.result.independent_e2e = independent_e2e;
      return readIndependentE2E(f.task, pin, publicKey)?.qa_run_id === pin.run_id;
    },
  });
  expect(JSON.parse(Buffer.from(result.body, 'base64url'))).toMatchObject({
    development_run_id: f.task.payload.current_run_id, criteria_sha256, qa_run_id: pin.run_id,
  });
});

it.each(['base', 'head'])('原单旧通过后 %s 变化必须重新执行', async side => {
  const f = fixture();
  const q = await signedFixture(f);
  await q.submit();
  expect(q.read()?.verdict).toBe('PASS');
  f.pin[side] = f.pull[side] = 'd'.repeat(40);
  if (side === 'head') {
    f.task.result.ship_candidate.head_sha = f.pin.head;
    f.task.result.coding_pathway_stage_verification.head_sha = f.pin.head;
  }
  expect(q.read()).toBeNull();
  await q.submit();
  expect(q.read()?.verdict).toBe('PASS');
  expect(q.writeProof).toHaveBeenCalledTimes(2);
  await expect(q.submit()).rejects.toThrow();
});

it('同一候选补齐完整凭证后，旧阶段待验清单不再阻断独立读回', async () => {
  const f = fixture();
  const result = f.task.result;
  result.coding_pathway_selection.acceptance.push('第二项');
  f.pin.criteria_sha256 = contract.criteriaDigest(result.coding_pathway_selection.acceptance);
  const full = result.coding_pathway_stage_verification;
  full.pending_criteria.push('第二项');
  result.coding_pathway_verification = { ...full, verdict: 'pass',
    evidence: [...full.evidence, { ...full.evidence[0], criterion: '第二项' }] };
  delete result.coding_pathway_verification.pending_criteria;
  delete result.coding_pathway_verification.stage;
  const q = await signedFixture(f);
  await q.submit();
  expect(q.read()?.verdict).toBe('PASS');
  f.pin.base = f.pull.base = 'd'.repeat(40);
  await q.submit();
  expect(q.read()?.verdict).toBe('PASS');
});

it.each(['acceptance', 'github-evidence', 'regression'])('独立双版验收快照 %s', scenario => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const args = ['tests/gp/f1/direct-cli-' + scenario + '.cjs'];
  if (scenario === 'acceptance') args.push('--host-ledger');
  const run = spawnSync(process.execPath, args, {
    cwd: root, encoding: 'utf8', timeout: 10000, env: { LANG: 'C.UTF-8' },
  });
  expect(run.error).toBeUndefined();
  expect(run.status, run.stderr).toBe(0);
}, 12000);

function priorFailure({ task, pin }, head) {
  const { repo, pr, base, criteria_sha256 } = pin;
  const authority_digest = '4'.repeat(64);
  const run_id = contract.qaRunId([task.id, null, task.claimed_by, repo, pr, base, head, authority_digest, criteria_sha256]);
  return { repo, pr, base, head, criteria_sha256, authority_digest, run_id, development_run_id: null,
    retry: null, exit_code: 1, code: 'CODING_MERGE_INDEPENDENT_RUN_FAILED' };
}

it('旧提交拒绝保留，新提交须独立实跑两版并验签读回', async () => {
  const f = fixture();
  const old = priorFailure(f, 'e'.repeat(40));
  f.task.result.coding_pathway_qa_failure = structuredClone(old);
  const q = await signedFixture(f);
  await q.submit();
  expect(f.runs.map(r => r.revision)).toEqual([f.pin.base, f.pin.head]);
  expect(q.read()).toMatchObject({ verdict: 'PASS', head: f.pin.head });
  expect(f.task.result.coding_pathway_qa_failure).toEqual(old);
  f.task.result.coding_pathway_qa_failure = priorFailure(f, f.pin.head);
  expect(q.read()).toBeNull();
});

it('同一提交、来源不明或错单的拒绝均阻止实跑', async () => {
  for (const change of [{}, { run_id: randomUUID() }, { repo: undefined }, { pr: 99999 },
    { criteria_sha256: '0'.repeat(64) }, { head: null }, { authority_digest: undefined }]) {
    const f = fixture();
    const head = Object.keys(change).length ? 'e'.repeat(40) : f.pin.head;
    f.task.result.coding_pathway_qa_failure = { ...priorFailure(f, head), ...change };
    await expect(f.run()).rejects.toThrow('direct_qa_ineligible');
    expect(f.runs).toHaveLength(0);
  }
});

it('后续失败及重复查询保留原拒绝，回到历史失败提交仍不能签发', async () => {
  const { recordCodingQaFailure } = await import('../../../packages/brain/src/lib/coding-qa-failure.js');
  const f = fixture();
  const original = priorFailure(f, f.pin.head);
  const next = priorFailure(f, 'e'.repeat(40));
  const result = f.task.result;
  result.coding_pathway_qa_failure = structuredClone(original);
  const pool = { query: async (_, values) => { result.coding_pathway_qa_failure = values[1]; } };
  for (let i = 0; i < 2; i++) {
    await recordCodingQaFailure(pool, f.task, next, { ...next, status: 'exited' });
    expect(result.coding_pathway_qa_failure.history).toEqual([original]);
  }
  await expect(f.run()).rejects.toThrow('direct_qa_ineligible');
  expect(f.runs).toHaveLength(0);
});

it('新提交不能复用历史被拒运行编号', async () => {
  const f = fixture();
  const old = priorFailure(f, 'e'.repeat(40));
  f.task.result.coding_pathway_qa_failure = old;
  f.pin.run_id = old.run_id;
  const q = await signedFixture(f);
  await expect(q.submit()).rejects.toThrow();
  expect(q.writeProof).not.toHaveBeenCalled();
});

it('旧提交先通过再因基线变化失败，只有新提交可重新实跑', async () => {
  const f = fixture();
  const q = await signedFixture(f);
  await q.submit();
  f.pin.base = f.pull.base = 'd'.repeat(40);
  const result = f.task.result;
  result.coding_pathway_qa_failure = priorFailure(f, f.pin.head);
  await expect(q.submit()).rejects.toThrow('direct_qa_ineligible');
  f.pin.head = f.pull.head = 'e'.repeat(40);
  result.ship_candidate.head_sha = result.coding_pathway_stage_verification.head_sha = f.pin.head;
  expect(q.read()).toBeNull();
  await q.submit();
  expect(q.read()).toMatchObject({ verdict: 'PASS', head: f.pin.head });
  expect(f.runs).toHaveLength(4);
});
