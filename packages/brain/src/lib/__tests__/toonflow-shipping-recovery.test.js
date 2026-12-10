import { describe, expect, it, vi } from 'vitest';
import { verifyToonflowShippingRecovery } from '../toonflow-shipping-recovery.js';
import { codingReceipt } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';

const taskId = 'aa1f01f5-b4de-4955-993b-407f95e4a8bf';
const runId = '7ef5a4a6-55b4-4fa2-bc8d-eec909e5bd50';
const repo = 'perfectuser21/zenithjoy-toonflow';
const branch = 'cp-original';
const oldBase = 'a'.repeat(40), oldHead = 'b'.repeat(40);
const base = 'c'.repeat(40), head = 'd'.repeat(40);
const url = `https://github.com/${repo}/pull/52`;
const actor = 'original-owner';
const identity = { task_id: taskId, run_id: runId, machine_id: 'us-mac-m4', account_id: 'team6', repo, branch };
const publicPin = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';

function fixture() {
  const result = codingReceipt(taskId);
  const artifact = { path: '/evidence', sha256: 'f'.repeat(64) };
  Object.assign(result.coding_pathway_selection, { actor, source_revision: publicPin });
  Object.assign(result.coding_pathway_verification, { actor, source_revision: publicPin, pr_url: url,
    head_sha: oldHead, evidence: [{ criterion: result.coding_pathway_selection.acceptance[0], ref: artifact.path, sha256: artifact.sha256 }] });
  result.ship_candidate = { schema_version: 1, task_id: taskId, stage: 'candidate', actor, repo, pr_number: 52,
    head_sha: oldHead, pr_url: url, pr_state: 'OPEN', merged: false, evidence: [artifact] };
  result.coding_pathway_prep_prd = { schema_version: 1, task_id: taskId, actor, run_id: runId, prd: '原始方案', next_steps: [] };
  const task = { id: taskId, status: 'failed', task_type: 'codex_dev', executor_kind: 'external-worker', claimed_by: null,
    payload: { repo: 'zenithjoy-toonflow', work_kind: 'coding_mutation', base_repo: repo, base_ref: 'refs/heads/master',
      base_sha: oldBase, branch, current_run_id: runId, map_scope: ['toonflow_managed_coding'] }, result };
  const oldRun = { task_id: taskId, run_id: runId, status: 'failed', ended_at: '2026-12-08T04:45:37Z',
    context: { source: 'executor', executor: 'codex-bridge', task_type: 'codex_dev',
      coding_launch: { ...identity, schema_version: 'fleet-coding-start/v1', status: 'accepted' } } };
  const request = { task_id: taskId, run_id: runId, repo, pr: 52, head: oldHead, base: oldBase, next_base: base, next_head: head };
  const response = { ...identity, schema_version: 'fleet-coding-inspect/v1', status: 'exited', exit_code: 1, signal: null };
  const inspectRun = vi.fn(async () => response);
  const compare = (from) => ({ status: 'ahead', ahead_by: 1, behind_by: 0, base_commit: { sha: from }, merge_base_commit: { sha: from } });
  const readGitHub = vi.fn(async path => {
    if (path === `/repos/${repo}/compare/${oldBase}...${base}`) return compare(oldBase);
    if (path === `/repos/${repo}/compare/${base}...${head}`) return compare(base);
    throw Error(`unexpected path ${path}`);
  });
  const verifyPull = vi.fn(async () => true);
  const input = { pool: {}, task, oldRun, request, alreadyReserved: false };
  return { ...input, response, inspectRun, verifyPull, readGitHub,
    run: () => verifyToonflowShippingRecovery(input, { inspectRun, verifyPull, readGitHub }), input };
}

describe('Toonflow 交付恢复只读核验', () => {
  it('关联原任务、真实终态的原运行与同一 PR 上的当前新提交和 master', async () => {
    const f = fixture();
    await expect(f.run()).resolves.toMatchObject({ status: 'identity_verified', task_id: taskId, run_id: runId, old_head: oldHead,
      old_base: oldBase, actor, repo, pr: 52, branch, head, base,
      required_before_recovery: ['same_change_scope', 'signed_frozen_acceptance_for_new_head', 'transactional_reservation'] });
    expect(f.inspectRun).toHaveBeenCalledTimes(1);
    expect(f.inspectRun).toHaveBeenCalledWith({ pool: f.pool, ...identity });
    expect(f.verifyPull).toHaveBeenCalledTimes(2);
    expect(f.verifyPull).toHaveBeenCalledWith({ repo, pr: 52, head, url }, base, branch);
    expect(f.readGitHub).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['旧候选不符', f => { f.request.head = 'e'.repeat(40); }],
    ['当前提交没有变化', f => { f.request.next_head = oldHead; }],
    ['错业务范围', f => { f.task.payload.map_scope.push('unrelated'); }],
    ['错 PR', f => { f.request.pr += 1; }],
    ['已有续跑占位', f => { f.input.alreadyReserved = true; }],
    ['续跑占位未查明', f => { delete f.input.alreadyReserved; }],
    ['原提交已变成 master', f => { f.request.next_base = oldHead; }],
    ['账本旧运行未结束', f => { f.oldRun.ended_at = null; }],
    ['错 worker 仓库', f => { f.oldRun.context.coding_launch.repo = 'perfectuser21/cecelia'; }],
  ])('对%s无外部副作用', async (_name, mutate) => {
    const f = fixture(); mutate(f);
    await expect(f.run()).resolves.toMatchObject({ status: 'blocked' });
    expect(f.inspectRun).not.toHaveBeenCalled();
    expect(f.verifyPull).not.toHaveBeenCalled();
    expect(f.readGitHub).not.toHaveBeenCalled();
  });

  it.each([
    ['worker 仍运行', f => { f.response.status = 'running'; }],
    ['worker 读回不同运行', f => { f.response.run_id = taskId; }],
    ['worker 成功退出', f => { f.response.exit_code = 0; }],
    ['新 master/分支不真实', f => f.verifyPull.mockResolvedValue(false)],
    ['GitHub 服务不可读', f => f.verifyPull.mockRejectedValue(Error('github unavailable'))],
    ['验证途中 PR 或 master 前移', f => f.verifyPull.mockResolvedValueOnce(true).mockResolvedValueOnce(false)],
    ['候选没有继承新 master', f => f.readGitHub.mockResolvedValue({ status: 'diverged', ahead_by: 1, behind_by: 1 })],
  ])('拒绝%s', async (_name, mutate) => {
    const f = fixture(); mutate(f);
    await expect(f.run()).resolves.toMatchObject({ status: 'blocked' });
  });
});
