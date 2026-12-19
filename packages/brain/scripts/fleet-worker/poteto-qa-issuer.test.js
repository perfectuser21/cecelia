import authorContract from './qa-author-contract.cjs';
import { casePin, selectProtectedCase } from './poteto-qa-cases.mjs';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readIndependentE2E } from '../../src/lib/poteto-independent-e2e.js';
import { codingStageReceipt, withLegacySelectionFields } from '../../src/routes/__tests__/helpers/coding-pathway-receipt.js';
import { createPotetoQaRunRevision } from './poteto-qa-codex.mjs';
import { issuePotetoQa, potetoQaObservationDigest } from './poteto-qa-issuer.mjs';

const sha256 = input => createHash('sha256').update(input).digest('hex');
const { privateKey, publicKey } = generateKeyPairSync('ed25519');

function nativeEvents(thread, verdict, extraEvents = []) {
  return [
    { type: 'thread.started', thread_id: thread }, { type: 'turn.started' },
    ...extraEvents,
    { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(verdict) } },
    { type: 'turn.completed' },
  ].map(event => JSON.stringify(event)).join('\n');
}

const workspace = 'perfectuser21/zenithjoy-workspace';
const toonflow = 'perfectuser21/zenithjoy-toonflow';
const workspaceCriteria = {
  'red-green': 'Workspace 开发入口说明记录已登记候选的 L3 后独立验收与原任务回执查询，且引用现有自动触发流程。',
  'keep-green': 'Workspace 开发入口继续保留已登记候选的 L3 后独立验收说明和原任务回执查询。',
};
const toonflowCriteria = {
  'red-green': '贡献指南的本地开发准备段能直接进入 Toonflow 现有中央开发技能步骤。',
  'keep-green': 'Toonflow 贡献指南的本地开发准备段继续保留中央开发技能直达入口。',
};

function fixture(headless = false, repo = 'perfectuser21/cecelia', criterion) {
  const taskId = randomUUID();
  const result = codingStageReceipt(taskId);
  const candidate = result.ship_candidate;
  candidate.repo = repo;
  candidate.pr_url = `https://github.com/${repo}/pull/${candidate.pr_number}`;
  result.coding_pathway_stage_verification.pr_url = candidate.pr_url;
  const pin = { task_id: taskId, repo: candidate.repo, pr: candidate.pr_number, base: 'e'.repeat(40), head: candidate.head_sha };
  const payload = { base_sha: 'd'.repeat(40), ...(headless ? { mode: 'headless', current_run_id: randomUUID() } : {}) };
  const task = { id: taskId, task_type: 'dev', status: 'in_progress', payload, result };
  const pull = { repo: pin.repo, pr: pin.pr, base: pin.base, head: pin.head, state: 'OPEN', merged: false };
  const criteria = result.coding_pathway_selection.acceptance;
  if (criterion) {
    criteria[0] = criterion;
    result.coding_pathway_stage_verification.evidence[0].criterion = criterion;
  }
  result.coding_pathway_stage_verification.evidence[0].protected_case = 'repository-ci';
  const input = { pin, qaActor: 'codex:protected-qa', stdin: '冻结输入：同样的断言和样本\n', afterMerge: criteria.slice(1) };
  const baseBytes = Buffer.from('fixture: business output differs');
  const headBytes = Buffer.from('fixture: business output matches');
  const baseThread = randomUUID(), headThread = randomUUID();
  const run = (request) => {
    const isHead = request.revision === pin.head;
    const observations = request.criteria.map(({ criterion }) => ({ criterion, case_id: 'repository-ci',
      case_pin: { kind: 'sha256', value: sha256('protected repository case') },
      observation: isHead ? '输出符合' : '输出有差异', bytes: isHead ? headBytes : baseBytes, passed: isHead }));
    const execution = {
      provider: 'codex', code: 0, repo: request.repo, revision: request.revision, actor: input.qaActor,
      qa_run_id: request.qa_run_id, stdin_sha256: sha256(request.stdin),
      observations,
    };
    return { ...execution, stdout: nativeEvents(isHead ? headThread : baseThread, { evidence_sha256: potetoQaObservationDigest(execution),
      ...(isHead ? { verdict: 'PASS+NOTES', notes: '后置项未纳入本次运行' } : { verdict: 'FAIL' }) }) };
  };
  const host = {
    signingKey: privateKey,
    readPullRequest: vi.fn(async () => ({ ...pull })),
    readTask: vi.fn(async () => structuredClone(task)),
    runRevision: vi.fn(async request => run(request)),
    writeProof: vi.fn(async ({ independent_e2e }) => { task.result.independent_e2e = independent_e2e; return true; }),
  };
  return { input, host, pin, pull, task, criteria, run, baseBytes, headBytes, baseThread, headThread, issue: () => issuePotetoQa(input, host) };
}

function protectedRecipeResult(f, request, { mode = 'red-green', baseExit = 1, headExit = 0,
  family = 'workspace-protected-handoff', mutate = item => item } = {}) {
  const result = f.run(request);
  const isHead = request.revision === f.pin.head;
  const exit = isHead ? headExit : baseExit;
  result.observations = result.observations.map(item => mutate({ ...item,
    case_id: `${family}-${mode}`,
    recipe: { mode, image: `sha256:${'d'.repeat(64)}`, exit_code: exit },
    passed: exit === 0, observation: `exit=${exit}`,
  }, isHead));
  result.stdout = nativeEvents(isHead ? f.headThread : f.baseThread, {
    verdict: exit === 0 ? 'PASS' : 'FAIL', evidence_sha256: potetoQaObservationDigest(result),
  });
  return result;
}

describe('受保护 Poteto QA 签发', () => {
  it('标准签发拒绝失败的 Toonflow 原单，且旧开发运行的凭证不能交给新运行', async () => {
    const f = fixture(true, toonflow);
    f.task.status = 'failed';
    await expect(f.issue()).rejects.toThrow('poteto_qa_candidate_changed');
    expect(f.host.runRevision).not.toHaveBeenCalled();
    expect(f.host.writeProof).not.toHaveBeenCalled();

    f.task.status = 'in_progress';
    await expect(f.issue()).resolves.toHaveProperty('signature');
    expect(readIndependentE2E(f.task, f.pin, publicKey, f.criteria.slice(1))).toMatchObject({ verdict: 'PASS+NOTES' });
    f.task.payload.current_run_id = randomUUID();
    expect(readIndependentE2E(f.task, f.pin, publicKey, f.criteria.slice(1))).toBeNull();
  });

  it('根据历史冻结字段签发并验签，同套冲突不得签发也不得复用凭证', async () => {
    const { task, host, pin, criteria, issue } = fixture();
    task.claimed_by = task.result.ship_candidate.actor;
    withLegacySelectionFields(task.result, true);
    const original = structuredClone(task.result.coding_pathway_selection);
    await expect(issue()).resolves.toHaveProperty('signature');
    expect(readIndependentE2E(task, pin, publicKey, criteria.slice(1))).toMatchObject({
      verdict: 'PASS+NOTES', pending_criteria: criteria.slice(1),
    });
    expect(task.result.coding_pathway_selection).toEqual(original);

    task.result.coding_pathway_selection.play = 'feature';
    await expect(issue()).rejects.toThrow('poteto_qa_candidate_unverified');
    expect(readIndependentE2E(task, pin, publicKey, criteria.slice(1))).toBeNull();
    expect(host.writeProof).toHaveBeenCalledTimes(1);
  });

  it('只有历史字段的原单也保持签发和验签一致', async () => {
    const { task, pin, criteria, issue } = fixture();
    withLegacySelectionFields(task.result);
    const original = structuredClone(task.result.coding_pathway_selection);
    await expect(issue()).resolves.toHaveProperty('signature');
    expect(readIndependentE2E(task, pin, publicKey, criteria.slice(1))).toMatchObject({
      verdict: 'PASS+NOTES', pending_criteria: criteria.slice(1),
    });
    expect(task.result.coding_pathway_selection).toEqual(original);
  });

  it('原单二次读回即使字段值等义改写也不签发', async () => {
    const { task, host, issue } = fixture();
    host.readTask.mockResolvedValueOnce(structuredClone(task));
    withLegacySelectionFields(task.result);
    await expect(issue()).rejects.toThrow('poteto_qa_task_changed');
    expect(host.writeProof).not.toHaveBeenCalled();
  });
  it.each([false,true])('用独立正本的准确阶段签发，仍真实执行一个合并前用例（含现行后置：%s）', async legacy => {
    const f = fixture();
    const recordedAt = '2026-12-10T16:00:00.000Z';
    f.task.result.ship_candidate.recorded_at = recordedAt;
    f.input.afterMerge = legacy ? [f.criteria[2]] : [];
    f.input.formatStageInput = pending => JSON.stringify({ after_merge: pending });
    const pending = f.criteria.slice(1);
    const receiptSha = sha256('由既有独立签名者的受保护登记正本');
    f.host.readStageApproval = vi.fn(async context => {
      expect(context.candidateRecordedAt).toBe(recordedAt);
      expect(context.identity).toMatchObject(f.pin);
      return { pending_criteria: legacy ? [f.criteria[1]] : pending, receipt_sha256: receiptSha };
    });
    f.host.runRevision.mockImplementation(async request => {
      if (request.criteria.some(({ criterion }) => pending.includes(criterion))) {
        throw Error('poteto_qa_probe_coverage_missing');
      }
      expect(JSON.parse(request.stdin).after_merge).toEqual(pending);
      return f.run(request);
    });
    const signed = await f.issue();
    const proof = JSON.parse(Buffer.from(signed.body, 'base64url'));
    expect(proof.stage_approval_sha256).toBe(receiptSha);
    expect(proof.evidence.map(({ pending: phase }) => phase ?? null)).toEqual([null, 'after_merge', 'after_merge']);
    expect(proof.evidence.map(item => item.stage_approval_sha256 ?? null))
      .toEqual([null, receiptSha, legacy ? null : receiptSha]);
    expect(readIndependentE2E(f.task, f.pin, publicKey, pending)).toMatchObject({
      stage_approval_sha256:receiptSha, stage_approval_pending_criteria:legacy?[pending[0]]:pending,
    });
    expect(f.host.runRevision).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('无登记标题用例按原候选签名，错候选=%s', async wrongHead => {
    const criterion = '独立验收：README.md 新增可见标题「部署验证」';
    const f = fixture(true, 'perfectuser21/zenithjoy-workspace', criterion);
    const image = `sha256:${'d'.repeat(64)}`;
    const binding = { task_id: f.pin.task_id, candidate_revision: wrongHead ? '9'.repeat(40) : f.pin.head };
    const testCase = selectProtectedCase(f.pin.repo, criterion, image, binding);
    f.host.runRevision.mockImplementation(async request => protectedRecipeResult(f, request, {
      mutate: item => ({ ...item, case_id: testCase.id, case_pin: { kind: 'sha256', value: casePin(testCase) } }),
    }));
    if (wrongHead) {
      await expect(f.issue()).rejects.toThrow('poteto_qa_recipe_binding_mismatch');
      expect(f.host.writeProof).not.toHaveBeenCalled();
    } else {
      await expect(f.issue()).resolves.toMatchObject({ signature: expect.any(String) });
      expect(f.host.writeProof).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    ['red-green', 1, true], ['red-green', 0, false], ['red-green', 125, false],
    ['keep-green', 0, true], ['keep-green', 1, false],
  ])('固定模式 %s 基线退出 %i 后按真实结果决定是否签发', async (mode, baseExit, accepted) => {
    const f = fixture(false, workspace, workspaceCriteria[mode]);
    f.host.runRevision.mockImplementation(async request => protectedRecipeResult(f, request, { mode, baseExit }));
    if (accepted) await expect(f.issue()).resolves.toHaveProperty('signature');
    else await expect(f.issue()).rejects.toThrow('poteto_qa_recipe_observation_mismatch');
    expect(f.host.writeProof).toHaveBeenCalledTimes(accepted ? 1 : 0);
  });

  it.each([
    item => ({ ...item, recipe: undefined }),
    item => ({ ...item, case_pin: { kind: 'sha256', value: 'a'.repeat(64) } }),
    item => ({ ...item, recipe: { ...item.recipe, image: `sha256:${'a'.repeat(64)}` } }),
    item => ({ ...item, recipe: { ...item.recipe, mode: 'keep-green' } }),
  ])('固定用例两侧必须具有相同受信绑定及有效观测', async change => {
    const f = fixture(false, workspace, workspaceCriteria['red-green']);
    f.host.runRevision.mockImplementation(async request => protectedRecipeResult(f, request, {
      mutate: (item, isHead) => isHead ? change(item) : item,
    }));
    await expect(f.issue()).rejects.toThrow('poteto_qa_recipe_observation_mismatch');
    expect(f.host.writeProof).not.toHaveBeenCalled();
  });

  it.each([
    [toonflow, toonflowCriteria['red-green'], 'red-green', 1, true],
    [toonflow, toonflowCriteria['keep-green'], 'keep-green', 0, true],
    [toonflow, toonflowCriteria['red-green'], 'red-green', 0, false],
    [toonflow, toonflowCriteria['keep-green'], 'keep-green', 1, false],
    [toonflow, '未经批准的贡献指南验收', 'red-green', 1, false],
    [workspace, toonflowCriteria['red-green'], 'red-green', 1, false],
  ])('Toonflow 固定用例按原验收、仓库和基线实际结果签发', async (repo, criterion, mode, baseExit, accepted) => {
    const f = fixture(false, repo, criterion);
    f.host.runRevision.mockImplementation(async request => protectedRecipeResult(f, request, {
      family: 'toonflow-protected-contributing', mode, baseExit,
    }));
    if (accepted) {
      const proof = await f.issue();
      expect(readIndependentE2E(f.task, f.pin, publicKey, f.criteria.slice(1))?.verdict).toBe('PASS');
      expect(JSON.parse(Buffer.from(proof.body, 'base64url')).evidence[0]).toMatchObject({
        criterion, head: { case_id: `toonflow-protected-contributing-${mode}` } });
    } else {
      await expect(f.issue()).rejects.toThrow('poteto_qa_recipe_observation_mismatch');
    }
    expect(f.host.writeProof).toHaveBeenCalledTimes(accepted ? 1 : 0);
  });

  it.each([true, false])('只接受已知启动元数据提示（known=%s）', async known => {
    const { host, run, issue } = fixture();
    host.runRevision.mockImplementation(async request => {
      const result = run(request);
      const rows = result.stdout.split('\n');
      const message = known ? "Model metadata for `gpt-6.2-sol` not found. Defaulting to fallback metadata; this can degrade performance and cause issues."
        : 'Authentication failed';
      rows.splice(1, 0, JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'error', message } }));
      return { ...result, stdout: rows.join('\n') };
    });
    if (known) await expect(issue()).resolves.toHaveProperty('signature');
    else await expect(issue()).rejects.toThrow('poteto_qa_native_turn_invalid');
  });
  it.each([false, true])('签发可由 Brain 验签的原单凭证（headless=%s）', async headless => {
    const fixtureData = fixture(headless);
    const { input, host, pin, task, criteria, baseBytes, headBytes, baseThread, headThread } = fixtureData;
    const envelope = await fixtureData.issue();
    const proof = JSON.parse(Buffer.from(envelope.body, 'base64url').toString('utf8'));
    const [baseRequest, headRequest] = host.runRevision.mock.calls.map(([request]) => request);
    expect(baseRequest).toEqual({ repo: pin.repo, task_id: task.id, revision: pin.base, candidate_revision: pin.head,
      qa_actor: input.qaActor, qa_run_id: proof.qa_run_id,
      stdin: input.stdin, criteria: [{ criterion: criteria[0] }] });
    expect(headRequest).toEqual({ ...baseRequest, revision: pin.head });
    expect(host.readPullRequest.mock.calls).toEqual([[pin.repo, pin.pr], [pin.repo, pin.pr]]);
    expect(host.readTask.mock.calls).toEqual([[task.id], [task.id]]);
    expect(host.writeProof).toHaveBeenCalledTimes(1);
    expect(host.writeProof).toHaveBeenCalledWith({ task_id: task.id, independent_e2e: envelope,
      expected: expect.objectContaining({ ...pin, acceptance: criteria, development_run_id: task.payload.current_run_id ?? null }) });
    expect(proof).toMatchObject({ ...pin, development_actor: task.result.ship_candidate.actor,
      development_run_id: task.payload.current_run_id ?? null,
      codex: { base: { thread_id: baseThread, events_sha256: sha256(fixtureData.run(baseRequest).stdout) },
        head: { thread_id: headThread, events_sha256: sha256(fixtureData.run(headRequest).stdout) } } });
    expect(proof.evidence).toEqual([
      { criterion: criteria[0], input_sha256: sha256(input.stdin),
        base: { observation: '输出有差异', sha256: sha256(baseBytes), case_id: 'repository-ci',
          case_pin: { kind: 'sha256', value: sha256('protected repository case') } },
        head: { observation: '输出符合', sha256: sha256(headBytes), case_id: 'repository-ci',
          case_pin: { kind: 'sha256', value: sha256('protected repository case') } } },
      ...criteria.slice(1).map(criterion => ({ criterion, pending: 'after_merge' })),
    ]);
    expect(readIndependentE2E(task, pin, publicKey, criteria.slice(1))).toMatchObject({
      qa_run_id: proof.qa_run_id, qa_actor: input.qaActor, verdict: 'PASS+NOTES', pending_criteria: criteria.slice(1),
    });
    const originalEnvelope = task.result.independent_e2e;
    const swapped = structuredClone(proof);
    swapped.evidence[0].head.case_pin.value = 'f'.repeat(64);
    const swappedBytes = Buffer.from(JSON.stringify(swapped));
    task.result.independent_e2e = { body: swappedBytes.toString('base64url'),
      signature: sign(null, swappedBytes, privateKey).toString('base64url') };
    expect(readIndependentE2E(task, pin, publicKey, criteria.slice(1))).toBeNull();
    task.result.independent_e2e = originalEnvelope;
    expect(readIndependentE2E(task, pin, publicKey, [])).toBeNull();
    expect(readIndependentE2E(task, { ...pin, base: 'f'.repeat(40) }, publicKey, criteria.slice(1))).toBeNull();
  });

  it.each(['repo', 'base', 'head', 'state'])('GitHub 第二次读回的 %s 改变时不回写', async field => {
    const { pin, pull, host, issue } = fixture();
    host.readPullRequest.mockResolvedValueOnce(pull).mockResolvedValueOnce({ ...pull, [field]: 'changed' });
    await expect(issue()).rejects.toThrow('poteto_qa_pull_changed');
    expect(host.runRevision).toHaveBeenCalledTimes(2);
    expect(host.writeProof).not.toHaveBeenCalled();
    expect(host.readPullRequest).toHaveBeenLastCalledWith(pin.repo, pin.pr);
  });

  it('GitHub 首次读回或独立身份不匹配时不启动执行', async () => {
    const { input, task, host, issue } = fixture();
    input.qaActor = task.result.ship_candidate.actor;
    await expect(issue()).rejects.toThrow('poteto_qa_actor_not_independent');
    host.readPullRequest.mockResolvedValueOnce(null);
    await expect(issue()).rejects.toThrow('poteto_qa_pull_changed');
    expect(host.runRevision).not.toHaveBeenCalled();
    expect(host.writeProof).not.toHaveBeenCalled();
  });

  it('原单重派、缺少派单 ID 或变更候选时拒签', async () => {
    const { task, host, issue } = fixture(true);
    host.readTask.mockResolvedValueOnce(structuredClone(task));
    task.payload.current_run_id = randomUUID();
    await expect(issue()).rejects.toThrow('poteto_qa_task_changed');
    delete task.payload.current_run_id;
    await expect(issue()).rejects.toThrow('poteto_qa_development_run_invalid');
    task.result.ship_candidate.head_sha = 'b'.repeat(40);
    await expect(issue()).rejects.toThrow('poteto_qa_candidate_changed');
    expect(host.writeProof).not.toHaveBeenCalled();
  });

  it('将未批准条目标记为后置时不执行也不签发', async () => {
    const { input, criteria, host, issue } = fixture();
    input.afterMerge = criteria;
    await expect(issue()).rejects.toThrow('poteto_qa_pending_not_approved');
    expect(host.runRevision).not.toHaveBeenCalled();
    expect(host.writeProof).not.toHaveBeenCalled();
  });

  it('阶段证据未配置受保护 case 时给出具体缺覆盖原因', async () => {
    const { task, host, issue, criteria } = fixture();
    delete task.result.coding_pathway_stage_verification.evidence[0].protected_case;
    await expect(issue()).resolves.toHaveProperty('signature');
    expect(host.runRevision).toHaveBeenCalledTimes(2);
    expect(host.runRevision.mock.calls[0][0].criteria).toEqual([{ criterion: criteria[0] }]);
  });

  it('Workspace 有头任务未获阶段审批时禁止签发及执行任何验收', async () => {
    const { input, host, task, pull, issue } = fixture(false, 'perfectuser21/zenithjoy-workspace');
    Object.assign(task, { executor_kind: 'headed-session', claimed_by: task.result.ship_candidate.actor });
    Object.assign(task.payload, { repo: 'zenithjoy-workspace', work_kind: 'coding_mutation',
      mode: 'headed', headed_manual: 'true', branch: 'cp-headed', routing_receipt_id: randomUUID() });
    Object.assign(pull, { base_ref: 'refs/heads/main', head_ref: task.payload.branch });
    Object.assign(input.pin, { development_run_id: null,
      criteria_sha256: authorContract.criteriaDigest(task.result.coding_pathway_selection.acceptance) });
    await expect(issue()).rejects.toThrow('poteto_qa_pending_not_approved');
    delete input.pin.development_run_id;
    delete input.pin.criteria_sha256;
    await expect(issue()).rejects.toThrow('poteto_qa_headed_task_mismatch');
    expect(host.runRevision).not.toHaveBeenCalled();
    expect(host.writeProof).not.toHaveBeenCalled();
  });

  it('stage pending 未获 after_merge 授权时仍全部实际验收，不由 null 跳过', async () => {
    const { input, host, issue, criteria } = fixture();
    input.afterMerge = [];
    await expect(issue()).resolves.toHaveProperty('signature');
    expect(host.runRevision).toHaveBeenCalledTimes(2);
    expect(host.runRevision.mock.calls[0][0].criteria).toEqual(criteria.map(criterion => ({ criterion })));
  });

  it.each([
    ['错 SHA', result => ({ ...result, revision: 'f'.repeat(40) }), 'execution_binding_invalid'],
    ['错运行', result => ({ ...result, qa_run_id: randomUUID() }), 'execution_binding_invalid'],
    ['错输入', result => ({ ...result, stdin_sha256: 'f'.repeat(64) }), 'execution_binding_invalid'],
    ['错账户', result => ({ ...result, actor: 'different:account' }), 'execution_binding_invalid'],
    ['非 Codex', result => ({ ...result, provider: 'fake' }), 'execution_binding_invalid'],
    ['未完成', result => ({ ...result, stdout: result.stdout.split('\n').slice(0, -1).join('\n') }), 'native_turn_invalid'],
    ['使用工具', (result, fixtureData) => ({ ...result, stdout: nativeEvents(fixtureData.headThread, { verdict: 'PASS' },
      [{ type: 'item.completed', item: { type: 'command_execution', aggregated_output: '{"verdict":"PASS"}' } }]) }), 'native_turn_invalid'],
    ['证据错绑', (result, fixtureData) => ({ ...result, stdout: nativeEvents(fixtureData.headThread, { verdict: 'PASS' }) }), 'native_evidence_mismatch'],
    ['重复线程', (result, fixtureData) => ({ ...result, stdout: nativeEvents(fixtureData.baseThread,
      { verdict: 'PASS', evidence_sha256: potetoQaObservationDigest(result) }) }), 'reused_native_thread'],
    ['未通过', (result, fixtureData) => ({ ...result, stdout: nativeEvents(fixtureData.headThread, { verdict: 'FAIL' }) }), 'head_verdict_failed'],
    ['无业务证据', result => ({ ...result, observations: [] }), 'observations_invalid'],
    ['业务失败', result => ({ ...result, observations: result.observations.map(item => ({ ...item, passed: false })) }), 'observation_invalid'],
  ])('%s 时拒绝回写', async (_label, mutate, error) => {
    const fixtureData = fixture();
    const { host, run, issue } = fixtureData;
    host.runRevision.mockImplementationOnce(async request => run(request))
      .mockImplementationOnce(async request => mutate(run(request), fixtureData));
    await expect(issue()).rejects.toThrow(`poteto_qa_${error}`);
    expect(host.writeProof).not.toHaveBeenCalled();
  });

  it('写回竞争导致宿主拒绝时不返回成功', async () => {
    const { host, task, issue } = fixture();
    host.writeProof.mockResolvedValueOnce(false);
    await expect(issue()).rejects.toThrow('poteto_qa_write_not_confirmed');
    expect(task.result.independent_e2e).toBeUndefined();
  });

  it('走真实子进程边界，传相同 stdin、逐版探针摘要，不继承宿主环境', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'poteto-qa-process-test-'));
    const authHome = path.join(root, 'auth'), scratchRoot = path.join(root, 'scratch'), codexBin = path.join(root, 'codex-fixture');
    const fixtureData = fixture(false, workspace, workspaceCriteria['red-green']);
    const { input, task, pin, criteria, host, issue } = fixtureData;
    vi.stubEnv('POTETO_ISSUER_TEST_SECRET', 'must-not-cross');
    try {
      fs.mkdirSync(authHome, { mode: 0o700 });
      fs.mkdirSync(scratchRoot, { mode: 0o700 });
      fs.writeFileSync(path.join(authHome, 'auth.json'), '{"auth_mode":"apikey","OPENAI_API_KEY":"fixture-only"}', { mode: 0o600 });
      fs.writeFileSync(codexBin, `#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
assert.equal(process.env.POTETO_ISSUER_TEST_SECRET, undefined);
assert.equal(process.env.CODEX_HOME, ${JSON.stringify(authHome)});
assert.deepEqual(fs.readdirSync(process.cwd()), []);
assert.equal(fs.readFileSync(0, 'utf8'), ${JSON.stringify(input.stdin)});
const args = process.argv.slice(2);
for (const flag of ['--json', '--ephemeral', '--ignore-user-config', 'shell_tool', 'unified_exec']) assert(args.includes(flag));
const instructions = JSON.parse(args.find(arg => arg.startsWith('developer_instructions=')).split('=').slice(1).join('='));
const probe = JSON.parse(instructions.split('Probe: ')[1]);
const verdict = { verdict: probe.checks.every(Boolean) ? 'PASS' : 'FAIL', evidence_sha256: probe.evidence_sha256 };
process.stdout.write((${nativeEvents.toString()})(require('node:crypto').randomUUID(), verdict));
`, { mode: 0o700 });
      const readIsolatedEvidence = vi.fn(async request => ({ ...request,
        observations: protectedRecipeResult(fixtureData, request).observations }));
      host.runRevision = createPotetoQaRunRevision({ actor: input.qaActor, codexBin, scratchRoot, model: 'fixture',
        codexAuth: { mode: 'api-only', home: authHome }, readIsolatedEvidence });
      await issue();
      expect(readIsolatedEvidence.mock.calls.map(([request]) => [request.revision, request.stdin])).toEqual([
        [pin.base, input.stdin], [pin.head, input.stdin],
      ]);
      expect(readIndependentE2E(task, pin, publicKey, criteria.slice(1))?.verdict).toBe('PASS');
      expect(fs.readdirSync(scratchRoot)).toEqual([]);
      readIsolatedEvidence.mockImplementationOnce(async request => ({ ...request, revision: pin.head }));
      await expect(issue()).rejects.toThrow('poteto_qa_probe_binding_invalid');
      expect(host.writeProof).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('登记仓签发绑定受管原单和开发运行', () => {
  function enrolled() {
    const repo = 'perfectuser21/zenithjoy-skills';
    const f = fixture(true, repo);
    f.task.task_type = 'codex_dev';
    f.pull.base_ref = 'refs/heads/release/live';
    Object.assign(f.task.payload, { registered_coding: true, work_kind: 'coding_mutation', repo: 'zenithjoy-skills',
      base_repo: repo, base_ref: f.pull.base_ref, base_sha: f.pin.base });
    f.pin.development_run_id = f.task.payload.current_run_id;
    f.pin.run_id = randomUUID();
    return f;
  }

  it('同任务双版本验收签名区分独立 QA 与原开发 run', async () => {
    const f = enrolled();
    const signed = await f.issue();
    const proof = JSON.parse(Buffer.from(signed.body, 'base64url'));
    expect(proof).toMatchObject({ repo: f.pin.repo, development_run_id: f.pin.development_run_id, qa_run_id: f.pin.run_id });
  });

  it.each([
    ['未登记', f => { delete f.task.payload.registered_coding; }],
    ['文本标志', f => { f.task.payload.registered_coding = 'true'; }],
    ['旧有头任务', f => { f.task.task_type = 'dev'; }],
    ['他仓实际身份', f => { f.task.payload.base_repo = 'another/zenithjoy-skills'; }],
    ['错误任务仓', f => { f.task.payload.repo = 'another/skills'; }],
    ['基线漂移', f => { f.task.payload.base_sha = '3'.repeat(40); }],
    ['默认分支漂移', f => { f.pull.base_ref = 'refs/heads/main'; }],
    ['缺开发运行', f => { delete f.pin.development_run_id; }],
    ['开发运行轮转', f => { f.task.payload.current_run_id = randomUUID(); }],
  ])('拒绝%s，签发器和容器均未启动', async (_, change) => {
    const f = enrolled();
    change(f);
    await expect(f.issue()).rejects.toThrow('registered_task_mismatch');
    expect(f.host.runRevision).not.toHaveBeenCalled();
    expect(f.host.writeProof).not.toHaveBeenCalled();
  });

  it('第二次原单读回已撤销登记时拒绝签发', async () => {
    const f = enrolled();
    const current = structuredClone(f.task);
    f.host.readTask.mockResolvedValueOnce(current);
    f.task.payload.registered_coding = false;
    await expect(f.issue()).rejects.toThrow('registered_task_mismatch');
    expect(f.host.runRevision).toHaveBeenCalledTimes(2);
    expect(f.host.writeProof).not.toHaveBeenCalled();
  });
});
