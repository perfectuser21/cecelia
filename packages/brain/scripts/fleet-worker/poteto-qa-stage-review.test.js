import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { codingStageReceipt } from '../../src/routes/__tests__/helpers/coding-pathway-receipt.js';
import { readIndependentE2E } from '../../src/lib/poteto-independent-e2e.js';
import { authorMissingCases } from './poteto-qa-author.mjs';
import { createReadOnlyQaSession } from './poteto-qa-codex.mjs';
import { liveQaStageContext, issuePotetoQa, potetoQaObservationDigest } from './poteto-qa-issuer.mjs';
import { createRegistrarHandler, createRegistrationReplay, createStageDecisionRegistration, createStageRegistration } from './poteto-qa-registrar-service.mjs';
import { reviewAndReadQaStage, reviewQaStage } from './poteto-qa-stage-review.mjs';
import { createPotetoQaStageStore } from './poteto-qa-stage-store.mjs';
import { createStageDecisionJournal } from './poteto-qa-stage-decision.mjs';
import { createStageDecisionOutbox } from './poteto-qa-stage-outbox.mjs';
import { readApplicableStage, sampleProtectedStage } from './poteto-qa-stage-sampling.mjs';
import { submitStageApproval, submitStageDecision } from './poteto-qa-stage-submit.mjs';
import author from './qa-author-contract.cjs';

const directories = [];
const sha = value => createHash('sha256').update(value).digest('hex');
const events = assessment => [{ type: 'thread.started', thread_id: randomUUID() }, { type: 'turn.started' },
  { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(assessment) } },
  { type: 'turn.completed' }].map(event => JSON.stringify(event)).join('\n');
afterEach(() => directories.splice(0).forEach(directory => fs.rmSync(directory, { recursive: true, force: true })));

function fixture(productionCriterion, repo = 'cecelia') {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'poteto-phase-review-')));
  directories.push(directory);
  const taskId = randomUUID();
  const result = codingStageReceipt(taskId);
  const candidate = result.ship_candidate;
  candidate.recorded_at = new Date(Date.now() - 1000).toISOString();
  const stage = result.coding_pathway_stage_verification;
  candidate.repo = 'perfectuser21/' + repo;
  candidate.pr_url = stage.pr_url = 'https://github.com/' + candidate.repo + '/pull/' + candidate.pr_number;
  const { acceptance } = result.coding_pathway_selection;
  if (productionCriterion) acceptance[2] = productionCriterion;
  stage.evidence.push({ ...stage.evidence[0], criterion: acceptance[1] });
  stage.pending_criteria = acceptance.slice(2);
  const task = { id: taskId, status: 'in_progress', task_type: 'dev', executor_kind: 'headed-session',
    claimed_by: candidate.actor, payload: { repo, headed_manual: 'true', work_kind: 'coding_mutation',
      branch: 'cp-original', routing_receipt_id: randomUUID(), base_sha: 'f'.repeat(40) }, result };
  const identity = { task_id: taskId, repo: candidate.repo, pr: candidate.pr_number, base: 'b'.repeat(40),
    head: candidate.head_sha, criteria_sha256: author.criteriaDigest(acceptance) };
  const pull = { ...identity, state: 'OPEN', merged: false, base_ref: 'refs/heads/main', head_ref: task.payload.branch };
  Object.assign(result, { coding_pathway_qa_failure: { code: 'CODING_MERGE_INDEPENDENT_CASE_MISSING', exit_code: 78,
    repo: identity.repo, pr: identity.pr, base: identity.base, head: identity.head, development_run_id: null,
    run_id: randomUUID(), criteria_sha256: identity.criteria_sha256 } });
  const binding = author.authorBinding(task);
  const child = { id: binding.author_task_id, parent_task_id: task.id, status: 'in_progress',
    task_type: 'codex_test_gen', executor_kind: 'external-worker', claimed_by: author.OWNER,
    payload: { registered_qa_author: binding } };
  const ledger = { readTask: async id => structuredClone(id === taskId ? task : child),
    readPullRequest: async () => ({ ...pull }) };
  const keys = generateKeyPairSync('ed25519');
  const store = createPotetoQaStageStore({ root: path.join(directory, 'stage'), publicKey: keys.publicKey,
    ownerUid: process.getuid(), readerGid: process.getgid(), protectParents: false });
  const readCase = ({ criterion }) => acceptance.slice(0, 2).includes(criterion) ? { criterion } : null;
  const reviewer = 'poteto:independent-reviewer';
  const registerStage = createStageRegistration({
    ledger, publicKey: keys.publicKey, store, readCase, ensureActive() {}, reviewer,
  });
  const context = liveQaStageContext(task, identity, pull);
  const runJudge = vi.fn(async prompt => {
    const input = JSON.parse(prompt);
    return { stdin_sha256: sha(prompt),
      stdout: events({ input_sha256: input.input_sha256, pending_criteria: input.eligible }) };
  });
  const { criteria, ...wire } = binding;
  return { task, identity, context, ledger, store, readCase, registerStage, runJudge, acceptance, keys, directory,
    authorPin: { ...wire, phase: 'case-author', run_id: author.authorRunId(task, binding, 0) },
    review: { reviewer, reviewKey: keys.privateKey,
      intent: result.coding_pathway_selection.intent, runJudge, registerStage, readCase } };
}

async function withJournaledSocket(f, body) {
  const journal = createStageDecisionJournal({ root: path.join(f.directory, 'journal'), publicKey: f.keys.publicKey,
    ownerUid: process.getuid(), readerGid: process.getgid(), protectParents: false });
  const registeredCriteria = new Set([f.acceptance[0]]);
  const readCase = key => registeredCriteria.has(key.criterion) ? { ...key, case_pin: {kind:'sha256',value:sha(key.criterion)} } : null;
  const registration = { ledger: f.ledger, publicKey: f.keys.publicKey, journal, readCase,
    ensureActive() {}, reviewer: f.review.reviewer };
  const outboxRoot = path.join(f.directory, 'outbox');
  fs.mkdirSync(outboxRoot, { mode: 0o700 });
  const openOutbox = () => createStageDecisionOutbox({ root: outboxRoot, publicKey: f.keys.publicKey,
    protectParents: false });
  let release;
  let started;
  const occupied = new Promise(resolve => { release = resolve; });
  const active = new Promise(resolve => { started = resolve; });
  const handle = createRegistrarHandler(async () => { started(); await occupied; return {}; },
    createStageRegistration({ ...registration, store: f.store }),
    { registerDecision: createStageDecisionRegistration(registration) });
  let drop = 2;
  const socket = path.join(f.directory, 'registrar.sock');
  const server = http.createServer((req, res) => {
    if (drop > 0 && req.url === '/v1/stage-decision') {
      drop -= 1;
      res.end = () => res.destroy();
    }
    void handle(req, res);
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(socket, resolve));
  try {
    const occupy = () => {
      const done = new Promise((resolve, reject) => {
        const req = http.request({ socketPath: socket, path: '/v1/register', method: 'POST' }, res => {
          res.resume();
          res.once('end', resolve);
        });
        req.once('error', reject);
        req.end('{}');
      });
      return { active, done, release };
    };
    return await body({ journal, registeredCriteria, readCase, outbox: openOutbox(), openOutbox, occupy,
      readStageApproval: f.store.read,
      submit: envelope => submitStageDecision(envelope, socket), registerStage: envelope => submitStageApproval(envelope, socket) });
  } finally { release(); await new Promise(resolve => server.close(resolve)); }
}

it('Workspace 有头授权不能用于 Cecelia 的独立决定预约，也不得触发抽样', async () => {
  const f = fixture(undefined, 'zenithjoy-workspace');
  const journal = createStageDecisionJournal({ root: path.join(f.directory, 'journal'), publicKey: f.keys.publicKey,
    ownerUid: process.getuid(), readerGid: process.getgid(), protectParents: false });
  const submit = vi.fn();
  await expect(sampleProtectedStage(f.context, { ...f.review, journal, submit, readStageApproval: f.store.read }))
    .rejects.toThrow('poteto_qa_stage_decision_context_invalid');
  expect(submit).not.toHaveBeenCalled();
  expect(f.runJudge).not.toHaveBeenCalled();
  expect(f.store.read(f.context)).toBeNull();
});

it('真实 Unix 丢失全部领取回执仍只由原受控签发者实跑，空决定保留，新增合前用例使旧后置凭证失效', async () => {
  const f = fixture();
  await withJournaledSocket(f, async ({ registeredCriteria, ...ctl }) => {
    const runJudge = vi.fn(async prompt => {
      const input = JSON.parse(prompt);
      expect(input.candidate).toEqual({ pr: f.identity.pr, head: f.identity.head, base: f.identity.base });
      expect(input.registered_before_merge).toEqual([...registeredCriteria]);
      const approved = input.independently_registered_cases.length > 1;
      if (approved) expect(input.previous_stage_decision.pending_criteria).toEqual([]);
      return { stdin_sha256: sha(prompt), stdout: events({ input_sha256: input.input_sha256,
        pending_criteria: approved ? input.eligible : [] }) };
    });
    const options = { ...f.review, ...ctl, runJudge };
    expect(await sampleProtectedStage(f.context, options)).toBeNull();
    expect(ctl.journal.read(f.context)?.decision?.pending_criteria).toEqual([]);
    expect(f.store.read(f.context)).toBeNull();
    expect(await sampleProtectedStage(f.context, options)).toBeNull();
    expect(runJudge).toHaveBeenCalledTimes(1);

    registeredCriteria.add(f.acceptance[1]);
    const approval = await sampleProtectedStage(f.context, options);
    expect(approval.pending_criteria).toEqual(f.acceptance.slice(2));
    expect(approval.receipt_sha256).toBe(ctl.journal.read(f.context).decision.receipt_sha256);
    expect(runJudge).toHaveBeenCalledTimes(2);
    await expect(sampleProtectedStage(f.context, options)).resolves.toEqual(approval);
    expect(runJudge).toHaveBeenCalledTimes(2);
    registeredCriteria.add(f.acceptance[2]);
    expect(readApplicableStage(f.context, options)).toBeNull();
    await expect(sampleProtectedStage(f.context, options)).resolves.toBeNull();
    expect(runJudge).toHaveBeenCalledTimes(2);
    expect(ctl.journal.read(f.context).decision.receipt_sha256).toBe(approval.receipt_sha256);
  });
});

it('判断中断且未产生签名时，新增材料也不能解除预约、重抽或被认作空决定', async () => {
  const f = fixture();
  await withJournaledSocket(f, async ({ registeredCriteria, openOutbox, ...ctl }) => {
    const options = { ...f.review, ...ctl };
    f.runJudge.mockRejectedValueOnce(Error('judge_interrupted'));
    await expect(sampleProtectedStage(f.context, options)).rejects.toThrow('judge_interrupted');
    const pending = ctl.journal.read(f.context);
    expect(pending).toMatchObject({ state: 'in_progress', claim: {
      materials: [{ criterion: f.acceptance[0], sha256: sha(f.acceptance[0]) }],
    } });
    expect(pending.decision).toBeFalsy();
    const submit = vi.fn(ctl.submit);
    for (const criterion of f.acceptance.slice(0, 2)) {
      registeredCriteria.add(criterion);
      const outbox = openOutbox();
      expect(outbox.read(f.context, pending.claim)).toBeNull();
      await expect(sampleProtectedStage(f.context, { ...options, outbox, submit })).resolves.toBeNull();
      expect(ctl.journal.read(f.context)).toEqual(pending);
      expect(readApplicableStage(f.context, options)).toBeNull();
      expect(f.store.read(f.context)).toBeNull();
    }
    expect(f.runJudge).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  });
});

it('独立裁决生成后登记器连续忙碌，另一入口只重送已签结果，模型始终只判断一次', async () => {
  const f = fixture();
  await withJournaledSocket(f, async ({ openOutbox, occupy, ...ctl }) => {
    let busy;
    const runJudge = vi.fn(async input => {
      const result = await f.runJudge(input);
      busy = occupy();
      await busy.active;
      return result;
    });
    const options = { ...f.review, ...ctl, runJudge };
    await expect(sampleProtectedStage(f.context, options)).rejects.toThrow('qa_stage_submit_registration_unconfirmed');
    const pending = ctl.journal.read(f.context);
    expect(pending.state).toBe('in_progress');
    const saved = openOutbox().read(f.context, pending.claim);
    expect(saved?.receipt_sha256).toMatch(/^[a-f0-9]{64}$/u);
    busy.release();
    await busy.done;

    await expect(sampleProtectedStage(f.context, { ...options, outbox: openOutbox() })).resolves.toEqual({
      pending_criteria: f.acceptance.slice(2), receipt_sha256: saved.receipt_sha256,
    });
    expect(runJudge).toHaveBeenCalledTimes(1);
    expect(ctl.journal.read(f.context).decision.receipt_sha256).toBe(saved.receipt_sha256);
  });
});

it('历史 v1 正本只在未获得当前合前用例时继续适用，新增登记不覆盖历史文件', async () => {
  const f = fixture();
  const legacy = await reviewQaStage(f.context, f.review);
  const current = { journal: { read: () => null }, readStageApproval: f.store.read, readCase: f.readCase };
  expect(readApplicableStage(f.context, current)).toMatchObject(legacy);
  const registered = key => key.criterion === legacy.pending_criteria[0]
    ? { ...key, case_pin: {kind:'sha256',value:sha(key.criterion)} } : f.readCase(key);
  expect(readApplicableStage(f.context, { ...current, readCase: registered })).toBeNull();
  expect(f.store.read(f.context)).toMatchObject(legacy);
});

it('Cecelia 补件只按该候选的独立授权预留，其他仓仍保留原名单', async () => {
  const f = fixture();
  await reviewQaStage(f.context, f.review);
  const runAsQa = vi.fn(async () => 'replayed');
  const replay = createRegistrationReplay({ cfg: { after_merge: [f.acceptance[0]] },
    ledger: f.ledger, stageStore: f.store, runAsQa });
  const request = { ...f.identity, proposals: [{ criterion: f.acceptance[0] }] };
  const stages = [];
  await expect(replay(request, stage => stages.push(stage))).resolves.toBe('replayed');
  expect(stages).toEqual(['STAGE_POLICY', 'LIVE_AUTHORITY', 'STAGE_POLICY', 'REPLAY']);
  await expect(replay({ ...request, proposals: [{ criterion: f.acceptance[2] }] }))
    .rejects.toThrow('qa_registrar_post_merge_reserved');
  await expect(replay({ ...request, repo: 'perfectuser21/zenithjoy-workspace' }))
    .rejects.toThrow('qa_registrar_post_merge_reserved');
  expect(runAsQa).toHaveBeenCalledTimes(1);
});

it.each(['cecelia', 'zenithjoy-workspace'])('%s 独立复核登记同一候选，首次签发和补件都只取合并前的真实用例', async repo => {
  const f = fixture(undefined, repo);
  const judge = vi.fn();
  const review = vi.fn(async (context,intent) => {
    await reviewQaStage(context, { ...f.review,intent });
    return f.store.read(context);
  });
  await expect(authorMissingCases(f.authorPin, { ledger: f.ledger, runJudge: judge, reviewKey: f.review.reviewKey,
    lookupRepo: () => ({ repo: f.identity.repo }), readCase: f.readCase, readStageApproval: review }))
    .resolves.toMatchObject({ status: 'registered' });
  expect(judge).not.toHaveBeenCalled();
  expect(review).toHaveBeenCalledTimes(1);
  const stage = f.store.read(f.context);
  expect(stage.pending_criteria).toEqual(f.acceptance.slice(2));

  const signing = generateKeyPairSync('ed25519');
  const runRevision = vi.fn(async req => {
    expect(req.criteria.map(item => item.criterion)).toEqual(f.acceptance.slice(0, 2));
    const passed = req.revision === f.identity.head;
    const result = { actor: req.qa_actor, repo: req.repo, revision: req.revision,
      qa_run_id: req.qa_run_id, stdin_sha256: sha(req.stdin), code: 0, provider: 'codex',
      observations: req.criteria.map(({ criterion }) => ({ criterion, case_id: 'runtime-tested',
        case_pin: { kind: 'sha256', value: sha(criterion) }, observation: 'exit=' + (passed ? 0 : 1),
        bytes: Buffer.from('case output ' + (passed ? 0 : 1)), passed })),
    };
    return { ...result, stdout: events({ verdict: passed ? 'PASS' : 'FAIL',
      evidence_sha256: potetoQaObservationDigest(result) }) };
  });
  await issuePotetoQa({ pin: { ...f.identity, development_run_id: null },
    qaActor: 'poteto:independent-issuer', stdin: '同输入' },
    { ...f.ledger, signingKey: signing.privateKey, readStageApproval: f.store.read, runRevision,
      writeProof: async ({ independent_e2e }) => { f.task.result.independent_e2e = independent_e2e; return true; } });
  expect(runRevision).toHaveBeenCalledTimes(2);
  expect(JSON.parse(Buffer.from(f.task.result.independent_e2e.body,'base64url')).stage_approval_sha256)
    .toBe(stage.receipt_sha256);
  expect(readIndependentE2E(f.task, f.identity, signing.publicKey, stage.pending_criteria))
    .toMatchObject({ verdict: 'PASS', pending_criteria: f.acceptance.slice(2) });
});

it.each(['same','absent','different'])('写后无法确认时以当前候选受保护正本的摘要判断 %s', async outcome => {
  const f = fixture();
  const registerStage = vi.fn(async envelope => {
    if (outcome !== 'absent') await f.registerStage(envelope);
    throw Error('qa_stage_submit_unavailable');
  });
  const readStageApproval = context => {
    const record = f.store.read(context);
    return outcome === 'different' ? { ...record,receipt_sha256:'0'.repeat(64) } : record;
  };
  const result = reviewAndReadQaStage(f.context,{ ...f.review,registerStage,readStageApproval });
  if (outcome === 'same') {
    await expect(result).resolves.toMatchObject({pending_criteria:f.context.stagePending});
  } else {
    await expect(result).rejects.toThrow(outcome === 'different'
      ? 'poteto_qa_stage_registration_conflict' : 'qa_stage_submit_unavailable');
  }
  expect(registerStage).toHaveBeenCalledTimes(1);
});

it('拒绝开发身份自行核准，也拒绝将现有合前用例改为后置', async () => {
  const f = fixture();
  await expect(reviewQaStage(f.context, { ...f.review, reviewer: f.task.claimed_by }))
    .rejects.toThrow('poteto_qa_stage_reviewer_invalid');
  expect(f.runJudge).not.toHaveBeenCalled();
  await expect(reviewQaStage(f.context, { ...f.review, readCase: () => null,
    registerStage: async envelope => createStageRegistration({
      ledger: f.ledger, publicKey: f.review.reviewKey, store: f.store,
      readCase: () => ({ existing: true }), ensureActive() {}, reviewer: f.review.reviewer,
    })(envelope),
  })).rejects.toThrow('qa_registrar_pre_merge_case_present');
  expect(f.store.read(f.context)).toBeNull();
});

it('受保护登记和作者都拒绝早于当前候选登记时间的阶段授权', async () => {
  const f = fixture();
  const now = Date.now();
  const candidate = f.task.result.ship_candidate;
  candidate.recorded_at = new Date(now - 10_000).toISOString();
  await expect(reviewQaStage(f.context, { ...f.review, now: () => now - 30_000 }))
    .rejects.toThrow('poteto_qa_stage_expired');
  candidate.recorded_at = new Date(now - 60_000).toISOString();
  await expect(reviewQaStage(f.context, { ...f.review, now: () => now - 30_000 })).resolves.toBeTruthy();
  candidate.recorded_at = new Date(now - 10_000).toISOString();
  await expect(authorMissingCases(f.authorPin, { ledger: f.ledger, runJudge: vi.fn(), reviewKey: f.review.reviewKey,
    lookupRepo: () => ({ repo: f.identity.repo }), readCase: f.readCase, readStageApproval: f.store.read }))
    .rejects.toThrow('poteto_qa_stage_expired');
});

it('独立审查可以拒绝将实际合前的缺失证据挪到合并后', async () => {
  const f = fixture('在隔离候选数据库读回配置值');
  const runJudge = vi.fn(async prompt => {
    const input = JSON.parse(prompt);
    expect(input.eligible).toEqual([f.acceptance[2]]);
    return { stdin_sha256: sha(prompt),
      stdout: events({ input_sha256: input.input_sha256, pending_criteria: [] }) };
  });
  await expect(reviewQaStage(f.context, { ...f.review, runJudge }))
    .resolves.toBeNull();
  expect(runJudge).toHaveBeenCalledOnce();
  expect(f.store.read(f.context)).toBeNull();
});

it('普通咨询任务不能经受保护阶段登记取得审批', async () => {
  const f = fixture();
  f.task.task_type = 'research';
  f.task.payload.work_kind = 'coding_review';
  await expect(reviewQaStage(f.context, f.review)).rejects.toThrow('poteto_qa_candidate_changed');
  expect(f.store.read(f.context)).toBeNull();
});

it('原调查的生产终态回执可进入独立审查，仍需受保护登记', async () => {
  const criterion = '生产原调查任务 78c1d4af 与原冻结 run 01365281 自然收到准确终态回执并结清历史预约，不另发业务请求或启动该旧模型。';
  const f = fixture(criterion);
  await expect(reviewQaStage(f.context, f.review)).resolves.toMatchObject({
    pending_criteria: [criterion],
  });
  expect(f.runJudge).toHaveBeenCalledTimes(1);
});

it('阶段审查的运行边界只允许原输入摘要和候选待验项', async () => {
  const f = fixture();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'poteto-stage-schema-'));
  directories.push(root);
  const home = path.join(root, 'auth');
  const bin = path.join(root, 'judge');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'auth.json'), '{"auth_mode":"apikey","OPENAI_API_KEY":"fixture-only"}',
    { mode: 0o600 });
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs=require('node:fs'), assert=require('node:assert/strict'), args=process.argv;
const input=JSON.parse(fs.readFileSync(0,'utf8'));
assert(args.includes('shell_tool'));
const schema=JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema')+1],'utf8'));
assert.deepEqual(schema.required,['input_sha256','pending_criteria']);
assert.equal(schema.additionalProperties,false);
assert.deepEqual(schema.properties.input_sha256.enum,[input.input_sha256]);
assert.deepEqual(schema.properties.pending_criteria.items.enum,input.eligible);
const decision={input_sha256:input.input_sha256,pending_criteria:input.eligible};
process.stdout.write([{type:'thread.started',thread_id:require('node:crypto').randomUUID()},{type:'turn.started'},
{type:'item.completed',item:{type:'agent_message',text:JSON.stringify(decision)}},{type:'turn.completed'}].map(e=>JSON.stringify(e)).join('\\n'));
`, { mode: 0o700 });
  const runJudge = createReadOnlyQaSession({ actor: f.review.reviewer, codexBin: bin, model: 'fixture',
    scratchRoot: root, codexAuth: { mode: 'api-only', home } });
  await expect(reviewQaStage(f.context, { ...f.review, runJudge })).resolves.toMatchObject({
    pending_criteria: f.acceptance.slice(2),
  });
});

it('阶段审查绑定当前候选和已登记合前用例，明确区分生产回执与可提前测试的逻辑', async () => {
  const f = fixture('正式发布后读回该次上线的实际回执，发布前保持未完成');
  await reviewQaStage(f.context, f.review);
  const [prompt] = f.runJudge.mock.calls[0];
  const { input_sha256, ...input } = JSON.parse(prompt);
  expect(input.candidate).toEqual({ pr: f.identity.pr, head: f.identity.head, base: f.identity.base });
  expect(input.registered_before_merge).toEqual(f.acceptance.slice(0, 2));
  expect(input.eligible).toEqual(f.acceptance.slice(2));
  expect(sha(JSON.stringify(input))).toBe(input_sha256);
});
