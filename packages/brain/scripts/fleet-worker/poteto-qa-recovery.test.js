import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { readIndependentE2E } from '../../src/lib/poteto-independent-e2e.js';
import { readToonflowRecoveryQaProof } from '../../src/lib/toonflow-recovery-qa-proof.js';
import { potetoQaObservationDigest } from './poteto-qa-issuer.mjs';
import { launchPotetoQa } from './poteto-qa-launch.mjs';
import { runManagedToonflowRecoveryQa } from './poteto-qa-recovery.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const repo = 'perfectuser21/zenithjoy-toonflow';
const now = 1789000000000;

function fixture() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pin = { phase: 'recovery-preflight', session_id: randomUUID(), authorization_id: randomUUID() };
  const binding = {
    task_id: randomUUID(), run_id: randomUUID(), routing_receipt_id: randomUUID(), repo, pr: 903,
    branch: 'cp-recovery-fixture', base: 'a'.repeat(40), head: 'b'.repeat(40), next_base: 'c'.repeat(40),
    next_head: 'd'.repeat(40), actor: 'original-owner', playbook: 'bug-fix', source_revision: 'e'.repeat(40),
    intent: '恢复同一候选的验收', acceptance: ['新验收', '合并后验收'], stage_pending: ['合并后验收'],
    frozen_evidence_sha256: 'f'.repeat(64), change_scope_sha256: '1'.repeat(64),
  };
  const worker = { machine_id: 'us-mac-m4', account_id: 'team6', profile_id: 'managed-coding-toonflow-qa', qa_actor: 'independent-qa' };
  const approval = { ...pin, actor: 'authorized-release-operator', issued_at: now - 1000, expires_at: now + 60000, worker };
  delete approval.phase;
  const receiptId = randomUUID();
  const authoritativeResult = { status: 'reserved', session_id: pin.session_id, authorization_id: pin.authorization_id,
    receipt_id: receiptId, recovery_run_id: receiptId };
  const responses = {
    consume: { status: 'claimed', approval, binding },
    revalidate: { status: 'current', approval, binding },
    result: authoritativeResult,
  };
  const fetchFn = vi.fn(async url => new Response(JSON.stringify(responses[url.pathname.split('/').at(-1)])));
  const runRevision = vi.fn(async request => {
    const head = request.revision === binding.next_head;
    const result = { repo: binding.repo, revision: request.revision, qa_run_id: request.qa_run_id, actor: worker.qa_actor,
      provider: 'codex', code: 0, stdin_sha256: digest(request.stdin), observations: request.criteria.map(({ criterion }) => ({
        criterion, passed: head, observation: head ? '业务结果正确' : '业务结果待修复',
        bytes: Buffer.from('isolated-result'), case_id: null, case_pin: { kind: 'sha256', value: digest('case-pin') },
      })) };
    const verdict = { verdict: head ? 'PASS' : 'FAIL', evidence_sha256: potetoQaObservationDigest(result) };
    return { ...result, stdout: [
      { type: 'thread.started', thread_id: randomUUID() }, { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(verdict) } },
      { type: 'turn.completed' },
    ].map(line => JSON.stringify(line)).join('\n') };
  });
  const deps = { brainUrl: 'https://brain.internal', workerToken: 'dedicated-test-token-'.repeat(3), actor: worker.qa_actor,
    signingKey: privateKey, runRevision, fetchFn, now: () => now };
  return { pin, binding, approval, responses, deps, publicKey, authoritativeResult, fetchFn, runRevision,
    run: () => runManagedToonflowRecoveryQa(pin, deps) };
}

describe('Toonflow 根 Worker 恢复签发', () => {
  it('按签前、对照、新旧证据重读和预约顺序执行，只交独立恢复签名', async () => {
    const f = fixture();
    await expect(f.run()).resolves.toEqual(f.authoritativeResult);
    const http = f.fetchFn.mock.calls;
    expect(http.map(([url]) => url.pathname)).toEqual(
      ['consume', 'revalidate', 'result'].map(action => `/api/brain/internal/coding-merge/toonflow-recovery/${action}`),
    );
    expect(http.every(([, options]) => options.method === 'POST' && options.redirect === 'error'
      && options.headers.authorization === `Bearer ${f.deps.workerToken}`)).toBe(true);
    const permit = { session_id: f.pin.session_id, authorization_id: f.pin.authorization_id };
    expect(http.slice(0, 2).map(([, options]) => JSON.parse(options.body))).toEqual([permit, permit]);
    const invocations = f.runRevision.mock.calls.map(([request]) => request);
    expect(invocations.map(request => request.revision)).toEqual([f.binding.next_base, f.binding.next_head]);
    expect(invocations[0].stdin).toBe(invocations[1].stdin);
    expect(invocations[0].criteria).toEqual([{ criterion: '新验收' }]);
    const submitted = JSON.parse(http[2][1].body);
    expect(submitted).toEqual({ ...permit, envelope: expect.any(Object) });
    const proof = readToonflowRecoveryQaProof(submitted.envelope, f.binding, f.publicKey, now);
    expect(proof?.claims).toMatchObject({
      development_run_id: f.binding.run_id, verdict: 'PASS',
      evidence: [expect.objectContaining({ criterion: '新验收' }), { criterion: '合并后验收', pending: 'after_merge' }],
    });
    expect(readIndependentE2E({ result: { independent_e2e: submitted.envelope } },
      { base: f.binding.next_base, head: f.binding.next_head }, f.publicKey)).toBeNull();
    expect(JSON.stringify(invocations)).not.toContain(f.deps.workerToken);
  });

  it.each([
    ['revalidate', value => ({ ...value, binding: { ...value.binding, next_head: '2'.repeat(40) } })],
    ['revalidate', value => ({ ...value, approval: { ...value.approval, expires_at: now } })],
    ['consume', value => ({ ...value, approval: { ...value.approval, authorization_id: randomUUID() } })],
    ['consume', value => ({ ...value, binding: { ...value.binding, repo: 'perfectuser21/cecelia' } })],
    ['consume', value => ({ ...value, approval: { ...value.approval, worker: { ...value.approval.worker, account_id: 'team5' } } })],
  ])('拒绝 %s 返回的漂移，不发预约请求', async (stage, mutate) => {
    const f = fixture();
    f.responses[stage] = mutate(f.responses[stage]);
    await expect(f.run()).rejects.toThrow('poteto_qa_recovery_session_unconfirmed');
    expect(f.runRevision).toHaveBeenCalledTimes(stage === 'consume' ? 0 : 2);
    expect(f.fetchFn.mock.calls.some(([url]) => url.pathname.endsWith('/result'))).toBe(false);
  });

  it('拒绝普通明文网络与额外 CLI 字段，且不会调用 Brain', async () => {
    const f = fixture();
    f.deps.brainUrl = 'http://brain.internal';
    await expect(f.run()).rejects.toThrow('poteto_qa_recovery_config_invalid');
    f.deps.brainUrl = 'https://brain.internal';
    f.pin.head = f.binding.next_head;
    await expect(f.run()).rejects.toThrow('poteto_qa_recovery_pin_invalid');
    expect(f.fetchFn).not.toHaveBeenCalled();
  });

  it('受保护启动器拒绝非 root 的恢复阶段', async () => {
    const getUid = vi.spyOn(process, 'getuid').mockReturnValue(501);
    try {
      await expect(launchPotetoQa(fixture().pin, '/unread-profile')).rejects.toThrow('poteto_qa_recovery_root_required');
    } finally {
      getUid.mockRestore();
    }
  });

  it('许可在基线完成后过期则不启动候选', async () => {
    const f = fixture();
    let time = now;
    f.deps.now = () => time;
    const execute = f.runRevision.getMockImplementation();
    f.runRevision.mockImplementation(async request => {
      const result = await execute(request);
      time = f.approval.expires_at;
      return result;
    });
    await expect(f.run()).rejects.toThrow('poteto_qa_recovery_session_unconfirmed');
    expect(f.runRevision).toHaveBeenCalledTimes(1);
    expect(f.fetchFn).toHaveBeenCalledTimes(1);
  });

  it('Brain 未读回同一许可和预约时拒绝宣告完成', async () => {
    const f = fixture();
    f.responses.result = { ...f.authoritativeResult, authorization_id: randomUUID() };
    await expect(f.run()).rejects.toThrow('poteto_qa_recovery_reservation_unconfirmed');
  });
});
