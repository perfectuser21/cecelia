import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { codingStageReceipt } from '../../../packages/brain/src/routes/__tests__/helpers/coding-pathway-receipt.js';
import { compareCli } from '../../../packages/brain/scripts/fleet-worker/poteto-qa-direct-tool.mjs';
import { verifyDirectCli, collectDirectCli } from '../../../packages/brain/scripts/fleet-worker/poteto-qa-direct.mjs';
import { readIndependentE2E } from '../../../packages/brain/src/lib/poteto-independent-e2e.js';

const criteriaDigest = criteria => createHash('sha256').update(JSON.stringify(criteria)).digest('hex');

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
    base: task.payload.base_sha, criteria_sha256: criteriaDigest(selection.acceptance) };
  const pull = { ...pin, base_ref: 'refs/heads/main', head_ref: branch, state: 'OPEN', merged: false };
  const runs = [];
  const host = { actor: 'codex:qa', entry: 'cli.mjs', image: 'sha256:' + 'c'.repeat(64),
    ledger: { readAuthority: async () => null, readTask: async () => task, readPullRequest: async () => pull },
    runSession: async request => {
      const args = { ...(f.entry && {entry:f.entry}), args: f.args ?? ['show'], stdin: '用户输入' };
      const pair = await compareCli(request, args, async ({ revision, operation }) => {
        if (f.execute) return f.execute(revision, operation);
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

it('仅有 Shipping 候选时即可开展双版实测，不要求先有独立报告', async () => {
  const f = fixture();
  delete f.task.result.coding_pathway_stage_verification;
  const candidate = f.task.result.ship_candidate;
  candidate.dod_evidence = {};
  candidate.facts = ['已登记候选'];
  Object.assign(candidate.evidence[0], { command: 'node cli.mjs', result: '候选已提交' });
  await expect(f.run()).resolves.toMatchObject({ verdict: 'PASS' });
  expect(f.runs.map(run => run.revision)).toEqual([f.pin.base, f.pin.head]);
});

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


function proofFixture(f) {
  const read = (pending = [], authority = null) => readIndependentE2E(f.task, f.pin, pending, authority);
  const replace = vi.fn(proof => { f.task.result.independent_e2e = proof; });
  const submit = async () => {
    const proof = await collectDirectCli(f.pin, f.host);
    replace(proof);
    return proof;
  };
  return { submit, read, replace };
}

it('独立实跑读回，保留单会话和两版绑定，拒绝错误、缺证及篡改', async () => {
  const f = fixture();
  const { submit, read, replace } = proofFixture(f);
  f.answer = { verdict: 'PASS+NOTES', notes: '仅离线' };
  const envelope = await submit();
  expect(read()).toMatchObject({ verdict: 'PASS+NOTES', pending_criteria: [], base: f.pin.base, head: f.pin.head });
  const json = JSON.stringify(envelope);
  expect(json).not.toContain('用户输入');
  expect(json).not.toContain('实际输出');
  expect(read(['待核实'])).toBeNull();
  expect(read([], { layers: [] })).toBeNull();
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

it('候选失败不生成独立验收证据', async () => {
  const failed = fixture();
  failed.output.code = 1;
  const bad = proofFixture(failed);
  await expect(bad.submit()).rejects.toThrow('direct_qa_failed');
  expect(bad.replace).not.toHaveBeenCalled();
});

it('现有独立验收 HTTP 入口能提交并读回本次隔离结果，提交漂移拒绝', async () => {
  const { default: express } = await import('express');
  const { default: request } = await import('supertest');
  const { createCodingMergeGateRouter } = await import('../../../packages/brain/src/routes/coding-merge-gate.js');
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
    app.use(express.json(), createCodingMergeGateRouter({ pool,
      transaction: (db, _id, action) => action(db), readCandidateImpact: async () => ({ required: false }) }));
    const call = method => request(app)[method]('/candidate/independent')
      .query({ repo, pr, head, base: pin.base }).set('Authorization', 'Bearer ' + token);
    const submit = async () => {
      const independent_e2e = await collectDirectCli(pin,host);
      const response = await call('post').send({ independent_e2e });
      expect(response.body).toMatchObject({ verdict: 'pass', independent: { verdict: 'PASS' } });
      expect(response.status).toBe(200);
    };
    await submit();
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
    await submit();
    expect((await call('get')).body.independent).toMatchObject({ head, base: active, verdict: 'PASS' });
    expect((await call('post').send({ independent_e2e: old })).status).toBe(409);
    expect(row.result.independent_e2e).not.toEqual(old);
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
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
  f.pin.criteria_sha256 = criteriaDigest(selection.acceptance);
  delete f.host.entry;
  const invoke = f.host.runSession;
  f.host.runSession = async request => {
    expect(request.description).toBe(f.task.description);
    f.entry = 'cli-' + request.acceptance.length + '.mjs';
    return invoke(request);
  };
  const q = proofFixture(f);
  const envelope = await q.submit();
  expect(q.read()?.verdict).toBe('PASS');
  expect(f.runs.map(r => r.operation.entry)).toEqual(['cli-3.mjs','cli-3.mjs','cli-2.mjs','cli-2.mjs','cli-1.mjs','cli-1.mjs']);
  const proof = structuredClone(envelope);
  proof.comparisons.pop();
  q.replace(proof);
  expect(q.read()).toBeNull();
});

it('历史原单使用原有剧本、版本和验收字段也能读回', async () => {
  const f = fixture();
  const { playbook, source_revision, acceptance, ...rest } = f.task.result.coding_pathway_selection;
  f.task.result.coding_pathway_selection = { ...rest, play: playbook, upstream_sha: source_revision, dod: acceptance };
  const q = proofFixture(f);
  await q.submit();
  expect(q.read()?.verdict).toBe('PASS');
  f.pin.base = f.pull.base = 'd'.repeat(40);
  await q.submit();
  expect(q.read()?.verdict).toBe('PASS');
});

it('双版实跑结果不另造运行编号', async () => {
  const f = fixture();
  f.pin.run_id = randomUUID();
  const q = proofFixture(f);
  await q.submit();
  expect(q.read().qa_run_id).toBe(f.pin.run_id);
});

it('正式 CLI 从同一受保护候选读取 F1 来源，跨单拒绝', async () => {
  const { directHost } = await import('../../../packages/brain/scripts/fleet-worker/poteto-qa-direct-session.mjs');
  const { runProtectedF1Probe } = await import('../../../packages/brain/scripts/fleet-worker/poteto-qa-probe.mjs');
  const { default: policy } = await import('../../../packages/brain/scripts/fleet-worker/coding-runner.cjs');
  const { default: fs } = await import('node:fs');
  const { pin } = fixture();
  const profile = { brain_url:'http://localhost:5221', brain_token_file:'brain', github_token_file:'github' };
  const fetchFn = vi.fn(async () => Response.json({ ...pin, verdict:'pass', authority:null }));
  vi.stubGlobal('fetch',fetchFn);
  try {
    vi.spyOn(policy,'requireProtectedParents').mockImplementation(() => {});
    vi.spyOn(fs,'openSync').mockImplementation(file => file);
    vi.spyOn(fs,'fstatSync').mockReturnValue({isFile:()=>true,nlink:1,uid:0,mode:0o600,size:100});
    vi.spyOn(fs,'closeSync').mockImplementation(() => {});
    vi.spyOn(fs,'readFileSync').mockImplementation(file => file.endsWith('.json') ? JSON.stringify(profile) : file);
    const host = directHost();
    vi.restoreAllMocks();
    expect(host.probe).toBe(runProtectedF1Probe);
    await expect(host.ledger.readAuthority(pin)).resolves.toBeNull();
    const [url,options] = fetchFn.mock.calls[0];
    expect(url.pathname).toBe('/api/brain/internal/coding-merge/candidate/authority');
    expect(Object.fromEntries(url.searchParams)).toEqual({repo:pin.repo,pr:String(pin.pr),base:pin.base,head:pin.head});
    expect(options.headers['X-Internal-Token']).toBe('brain');
    await expect(host.ledger.readAuthority({...pin,task_id:randomUUID()})).rejects.toThrow('direct_qa_authority_invalid');
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('直接验收仅接受受管 F1 双版全层观测并绑定原单读回', async () => {
  const { f1LayerObservation } = await import('../../../packages/brain/src/f1-authority-evidence/evidence.js');
 const authority={schema_version:'f1-authority/v1',digest:'9'.repeat(64),activity_id:'aad25bdb-bdd6-47f4-9a99-e1176e23ac8b',workflow_id:'3c55862e-8507-4e8f-a249-a2db302a0c69',capability_id:'e6f803f2-8c48-4cce-a7a1-5b1bda5e9c29',activity_version_id:randomUUID(),workflow_version_id:randomUUID(),revision:'e'.repeat(40),source_set_sha256:'b'.repeat(64),contract_sha256:'c'.repeat(64),layers:['scripted','unexpected_observation','exploration'].map((layer,i)=>({layer,case_id:`f1.${layer}`,criterion:`F1 ${layer}`,driver_path:`packages/brain/scripts/f1-authority/${layer}.mjs`,content_sha256:String(i+1).repeat(64)}))};
  authority.digest = '3903bf8c139b5f2096464be937f6c2ed3d04aae8dde64b6bcced0f4df250df21';
  const f = fixture();
  const pin = { ...f.pin, authority_digest: authority.digest, run_id: randomUUID() };
  await expect(collectDirectCli(pin,f.host)).rejects.toThrow('direct_qa_authority_invalid');
  f.host.ledger.readAuthority = vi.fn(async () => structuredClone(authority));
  const observe = request => {
    const observations = authority.layers.map(layer => {
      const exit = request.revision === pin.base ? 1 : 0;
      const f1_layer = f1LayerObservation(authority, layer, request, exit, Buffer.from('result'), Buffer.alloc(0));
      return { criterion:layer.criterion, passed:!exit, f1_layer, bytes:Buffer.from(JSON.stringify({ f1_layer })) };
    });
    return { ...request, observations };
  };
  f.host.probe = vi.fn(observe);
  const proof = await collectDirectCli(pin,f.host);
  expect(f.host.probe.mock.calls.map(([request]) => request.revision)).toEqual([pin.base,pin.head]);
  expect(proof.f1_base_layers.map(layer => layer.exit_code)).toEqual([1,1,1]);
  f.host.probe.mockImplementationOnce(request => ({ ...observe(request), task_id:randomUUID() }));
  await expect(collectDirectCli(pin,f.host)).rejects.toThrow('direct_qa_probe_mismatch');
  f.host.ledger.readAuthority.mockResolvedValueOnce(authority).mockResolvedValueOnce(null);
  await expect(collectDirectCli(pin,f.host)).rejects.toThrow('direct_qa_authority_changed');
  await expect(collectDirectCli(f.pin,f.host)).rejects.toThrow('direct_qa_authority_invalid');
  f.task.result.independent_e2e = proof;
  expect(readIndependentE2E(f.task,pin,[],authority)?.verdict).toBe('PASS');
  expect(readIndependentE2E(f.task,pin,[],null)).toBeNull();
  expect(readIndependentE2E(f.task,pin,[],{...authority,digest:'a'.repeat(64)})).toBeNull();
  for(const mutate of [
    p => p.f1_base_layers.pop(),
    p => p.f1_authority.layers[1].exit_code=1,
    p => p.task_id=randomUUID(),
    p => p.f1_authority.qa_run_id=randomUUID(),
  ]){
    f.task.result.independent_e2e=structuredClone(proof);
    mutate(f.task.result.independent_e2e);
    expect(readIndependentE2E(f.task,pin,[],authority)).toBeNull();
  }
});

it('无头派发由冻结判据计算摘要，仍绑定开发运行和独立运行', async () => {
  const f = fixture();
  Object.assign(f.task, { task_type: 'codex_dev', executor_kind: 'external-worker' });
  Object.assign(f.task.payload, { mode: 'headless', current_run_id: randomUUID() });
  const pin = { ...f.pin, run_id: randomUUID() };
  const result = await collectDirectCli(pin,f.host);
  expect(result).toMatchObject({
    development_run_id: f.task.payload.current_run_id, criteria_sha256: pin.criteria_sha256, qa_run_id: pin.run_id,
  });
});

it.each(['base', 'head'])('原单旧通过后 %s 变化必须重新执行', async side => {
  const f = fixture();
  const q = proofFixture(f);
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
  expect(q.replace).toHaveBeenCalledTimes(2);
  await expect(q.submit()).rejects.toThrow();
});

it('同一候选补齐完整凭证后，旧阶段待验清单不再阻断独立读回', async () => {
  const f = fixture();
  const result = f.task.result;
  result.coding_pathway_selection.acceptance.push('第二项');
  f.pin.criteria_sha256 = criteriaDigest(result.coding_pathway_selection.acceptance);
  const full = result.coding_pathway_stage_verification;
  full.pending_criteria.push('第二项');
  result.coding_pathway_verification = { ...full, verdict: 'pass',
    evidence: [...full.evidence, { ...full.evidence[0], criterion: '第二项' }] };
  delete result.coding_pathway_verification.pending_criteria;
  delete result.coding_pathway_verification.stage;
  const q = proofFixture(f);
  await q.submit();
  expect(q.read()?.verdict).toBe('PASS');
  f.pin.base = f.pull.base = 'd'.repeat(40);
  await q.submit();
  expect(q.read()?.verdict).toBe('PASS');
});


it('在本地 Git 各自的提交上执行同一个 CLI 并读回双版证据', async () => {
  const dir = mkdtempSync(join(tmpdir(),'pstack-cli-'));
  const git = (...args) => execFileSync('git',args,{cwd:dir,encoding:'utf8'}).trim();
  try {
    git('init','-q');
    const f = fixture();
    for (const [side,method] of [['base','floor'],['head','ceil']]) {
      writeFileSync(join(dir,'cli.mjs'), `console.log(Math.${method}(2.4))`);
      git('add','cli.mjs');
      git('-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','-qm',side);
      f.pin[side] = f.pull[side] = git('rev-parse','HEAD');
    }
    f.task.payload.base_sha = f.pin.base;
    f.task.result.ship_candidate.head_sha = f.task.result.coding_pathway_stage_verification.head_sha = f.pin.head;
    const observations = [];
    f.execute = (revision, operation) => {
      const script = git('show',revision+':'+operation.entry);
      const stdout = execFileSync(process.execPath,['-e',script,...operation.args],{input:operation.stdin,encoding:'utf8'});
      observations.push([revision,stdout.trim()]);
      return {code:0,stdout,stderr:''};
    };
    const q = proofFixture(f);
    await q.submit();
    expect(observations).toEqual([[f.pin.base,'2'],[f.pin.head,'3']]);
    expect(q.read()).toMatchObject({verdict:'PASS',head:f.pin.head,base:f.pin.base});
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
});
