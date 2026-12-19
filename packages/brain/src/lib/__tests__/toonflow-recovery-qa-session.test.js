import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createToonflowRecoveryQaSessions } from '../toonflow-recovery-qa-session.js';
import { buildToonflowRecoveryQaBinding, readToonflowRecoveryQaProof } from '../toonflow-recovery-qa-proof.js';
import { readIndependentE2E } from '../poteto-independent-e2e.js';

function fixture() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const taskId = randomUUID(), oldRun = randomUUID(), route = randomUUID();
  const repo = 'perfectuser21/zenithjoy-toonflow', branch = 'cp-fixture';
  const oldBase = 'a'.repeat(40), oldHead = 'b'.repeat(40), base = 'c'.repeat(40), head = 'd'.repeat(40);
  const pr = 541, actor = 'original-owner', qaActor = 'protected:toonflow:qa';
  const request = { task_id: taskId, run_id: oldRun, repo, pr, head: oldHead, base: oldBase, next_head: head, next_base: base };
  const acceptance = ['贡献指南中有要求标题'];
  const selection = { actor, playbook: 'bug-fix', source_revision: 'e'.repeat(40), intent: '补标题', acceptance };
  const identity = { status: 'identity_verified', task_id: taskId, run_id: oldRun, repo, pr, branch, actor, base, head,
    old_base: oldBase, old_head: oldHead, url: `https://github.com/${repo}/pull/${pr}`, frozen_pending_criteria: [] };
  const scope = { status: 'change_scope_verified', identity, paths: ['CONTRIBUTING.md'] };
  const task = { id: taskId, status: 'failed', payload: { note: 'opaque', current_run_id: oldRun, routing_receipt_id: route },
    result: { ship_candidate: { actor, repo, pr_number: pr, head_sha: oldHead, pr_url: identity.url },
      coding_pathway_selection: selection, coding_pathway_prep_prd: { task_id: taskId, actor, run_id: oldRun, prd: '原需求' } } };
  const context = { task, identity, scope, routeId: route };
  const auth = { actor: 'authorized-operator', authorization_id: randomUUID(), expires_at: 20_000 };
  const worker = { machine_id: 'us-mac-m4', account_id: 'team6', profile_id: 'managed-coding-toonflow-qa', qa_actor: qaActor };
  let now = 10_000;
  const native = verdict => ({ thread_id: randomUUID(), events_sha256: '9'.repeat(64), verdict });
  const output = { observation: 'fixture evidence', sha256: '8'.repeat(64) };
  const claims = { schema_version: 'poteto-independent-e2e/v1', task_id: taskId, repo, pr, base, head,
    development_actor: actor, development_run_id: oldRun, qa_run_id: randomUUID(), qa_actor: qaActor,
    playbook: selection.playbook, source_revision: selection.source_revision, verdict: 'PASS',
    evidence: [{ criterion: acceptance[0], input_sha256: '7'.repeat(64), base: output, head: output }],
    codex: { base: native('FAIL'), head: native('PASS') } };
  const deps = { worker, signingKey: privateKey, now: () => now, ttlMs: 2000,
    resolveVerifiedContext: vi.fn(async () => structuredClone(context)), authorize: vi.fn(async () => ({ ...auth })),
    runQa: vi.fn(async () => ({ ...claims })) };
  return { request, context, auth, deps, publicKey, worker, claims, now: () => now, setNow: value => { now = value; } };
}

describe('Toonflow 恢复签发许可', () => {
  it('只向授权根 QA 放行一次，回读同一验证上下文并签出独立用途凭证', async () => {
    const f = fixture(), service = createToonflowRecoveryQaSessions(f.deps);
    const permit = await service.create(f.request, f.auth.authorization_id, f.worker);
    expect(buildToonflowRecoveryQaBinding(f.context, f.request)).not.toBeNull();
    expect(f.deps.resolveVerifiedContext).toHaveBeenCalledTimes(1);
    expect(f.deps.authorize).toHaveBeenCalledTimes(1);
    expect(permit).toMatchObject({ status: 'ready', session_id: expect.any(String), expires_at: 12_000 });
    const competing = await Promise.all([service.consume(permit.session_id, f.worker), service.consume(permit.session_id, f.worker)]);
    const signed = competing.find(result => result.status === 'signed');
    expect(competing).toContainEqual({ status: 'blocked', code: 'TOONFLOW_RECOVERY_QA_SESSION_UNAVAILABLE' });
    expect(f.deps.runQa).toHaveBeenCalledTimes(1);
    expect(f.deps.runQa).toHaveBeenCalledWith(expect.objectContaining({ ...f.request,
      routing_receipt_id: f.context.routeId, acceptance: f.context.task.result.coding_pathway_selection.acceptance }));
    expect(f.deps.resolveVerifiedContext).toHaveBeenCalledTimes(3);
    const binding = buildToonflowRecoveryQaBinding(f.context, f.request);
    expect(readToonflowRecoveryQaProof(signed.envelope, binding, f.publicKey, f.now())).toMatchObject({
      approval: { authorization_id: f.auth.authorization_id, actor: f.auth.actor },
      claims: { development_run_id: f.request.run_id, head: f.request.next_head },
    });
    const projection = { ...f.context.task, result: { ...f.context.task.result, independent_e2e: signed.envelope } };
    expect(readIndependentE2E(projection, f.context.identity, f.publicKey)).toBeNull();
    const raw = JSON.parse(Buffer.from(signed.envelope.body, 'base64url').toString('utf8'));
    projection.result.independent_e2e = { signature: signed.envelope.signature,
      body: Buffer.from(JSON.stringify(raw.claims)).toString('base64url') };
    expect(readIndependentE2E(projection, f.context.identity, f.publicKey)).toBeNull();
    await expect(service.create(f.request, f.auth.authorization_id, f.worker))
      .resolves.toMatchObject({ status: 'blocked' });
  });

  it('错误 Worker 和冻结字段漂移都拒绝并且不执行验收', async () => {
    const f = fixture(), service = createToonflowRecoveryQaSessions(f.deps);
    await expect(service.create(f.request, f.auth.authorization_id, { ...f.worker, account_id: 'team5' }))
      .resolves.toMatchObject({ status: 'blocked' });
    expect(f.deps.resolveVerifiedContext).not.toHaveBeenCalled();
    const permit = await service.create(f.request, f.auth.authorization_id, f.worker);
    await expect(service.consume(permit.session_id, { ...f.worker, qa_actor: 'forged' })).resolves.toMatchObject({ status: 'blocked' });
    f.context.task.result.coding_pathway_prep_prd.prd = '另一个需求';
    await expect(service.consume(permit.session_id, f.worker)).resolves.toMatchObject({ status: 'blocked' });
    expect(f.deps.runQa).not.toHaveBeenCalled();
  });

  it('过期、实时候选变化、失权或错误旧 Run 的签发结果都不会产生凭证', async () => {
    for (const scenario of ['expired', 'head_changed', 'auth_revoked', 'wrong_run']) {
      const f = fixture(), service = createToonflowRecoveryQaSessions(f.deps);
      const permit = await service.create(f.request, f.auth.authorization_id, f.worker);
      if (scenario === 'expired') f.setNow(12_000);
      if (scenario === 'head_changed') f.context.identity.head = 'f'.repeat(40);
      if (scenario === 'auth_revoked') f.deps.authorize.mockResolvedValue(null);
      if (scenario === 'wrong_run') f.claims.development_run_id = randomUUID();
      await expect(service.consume(permit.session_id, f.worker)).resolves.toMatchObject({ status: 'blocked' });
      expect(f.deps.runQa).toHaveBeenCalledTimes(scenario === 'wrong_run' ? 1 : 0);
    }
  });

  it('实际探针完成后路由变更仍不会签名，也不能重新使用许可', async () => {
    const f = fixture(), service = createToonflowRecoveryQaSessions(f.deps);
    const permit = await service.create(f.request, f.auth.authorization_id, f.worker);
    const newRoute = randomUUID();
    f.deps.runQa.mockImplementation(async () => {
      f.context.routeId = newRoute;
      f.context.task.payload.routing_receipt_id = newRoute;
      return f.claims;
    });
    await expect(service.consume(permit.session_id, f.worker)).resolves.toMatchObject({ status: 'blocked' });
    await expect(service.consume(permit.session_id, f.worker)).resolves.toMatchObject({ status: 'blocked' });
    expect(f.deps.runQa).toHaveBeenCalledTimes(1);
  });

  it('无显式保护依赖时不可发许可', async () => {
    const f = fixture();
    const service = createToonflowRecoveryQaSessions();
    await expect(service.create(f.request, f.auth.authorization_id, f.worker)).resolves.toMatchObject({ status: 'blocked' });
  });
});
