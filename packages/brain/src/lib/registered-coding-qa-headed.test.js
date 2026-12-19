import { expect, it, vi } from 'vitest';
import author from '../../scripts/fleet-worker/qa-author-contract.cjs';
import { directory } from '../execution-directory/directory.js';
import { codingStageReceipt } from '../routes/__tests__/helpers/coding-pathway-receipt.js';
import { createRegisteredCodingQaJob } from './registered-coding-qa.js';

const repo = 'perfectuser21/cecelia';
const initialBase = '1'.repeat(40);
const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const runId = 'd09661c2-9052-47bd-8d6f-5c64dfab2b9d';
const id = '26cb14ce-67af-4212-ba66-d57feeca7409';
const pr = 41;
const url = `https://github.com/${repo}/pull/${pr}`;
const snapshot = {
  version: 'test', expiresAt: Date.now() + 30_000,
  nodes: [{ canonical_id: 'us-mac-m4', state: 'active', machine_status: 'active', grants: [] }],
};

function fixture({ missingReceipt = false } = {}) {
  const result = codingStageReceipt(id);
  const actor = result.ship_candidate.actor;
  Object.assign(result.ship_candidate, { repo, pr_number: pr, pr_url: url, head_sha: head });
  Object.assign(result.coding_pathway_stage_verification, { pr_url: url, head_sha: head });
  for (const proof of [result.coding_pathway_selection, result.coding_pathway_stage_verification]) {
    proof.source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
  }
  const criteriaSha = author.criteriaDigest(result.coding_pathway_selection.acceptance);
  const worker = {
    status: 'exited', exit_code: 78, signal: null, repo, development_run_id: null,
    run_id: runId, criteria_sha256: criteriaSha,
  };
  result.coding_pathway_qa_failure = {
    code: 'CODING_MERGE_INDEPENDENT_CASE_MISSING', pr, base, head,
    development_run_id: null, run_id: runId, exit_code: 78, retry: '1234',
    ...(!missingReceipt && { repo, criteria_sha256: criteriaSha }),
  };
  const task = {
    id, task_type: 'dev', status: 'in_progress', executor_kind: 'headed-session', claimed_by: actor, result,
    payload: {
      repo: 'cecelia', work_kind: 'coding_mutation', mode: 'headed', headed_manual: 'true',
      branch: 'cp-headed', base_sha: initialBase, routing_receipt_id: '018ceb15-42bb-4edb-8d16-7130b1c61245',
    },
  };
  return { task, worker };
}

it('日常独立验收缺用例时重新鉴定已有回执，将变基后的 Cecelia 候选交给独立作者', async () => {
  const { task, worker } = fixture();
  const pool = { query: vi.fn(async () => ({ rows: [task] })) };
  const verifyHeadedCandidate = vi.fn(async () => true);
  const dispatch = vi.fn(async () => worker);
  const advanceAuthor = vi.fn(async () => true);
  const job = createRegisteredCodingQaJob({ isolated: () => false, dispatch, verifyHeadedCandidate, advanceAuthor });

  await directory.withSnapshot(snapshot, async () => {
    await expect(job(pool)).resolves.toMatchObject({ started: 1, unavailable: 0 });
    expect(verifyHeadedCandidate).toHaveBeenCalledWith(pool, task, { repo, pr, base, head, url }, base);
    const repairCandidate = { repo, pr, base, head, url, headedCaseRepair: true };
    expect(dispatch).toHaveBeenCalledWith({ pool, task, candidate: { ...repairCandidate, retry: '1234' }, action: 'inspect' });
    expect(advanceAuthor).toHaveBeenCalledWith({ pool, task, candidate: repairCandidate, dispatch });

    verifyHeadedCandidate.mockResolvedValue(false);
    dispatch.mockClear();
    advanceAuthor.mockClear();
    await expect(job(pool)).resolves.toMatchObject({ started: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(advanceAuthor).not.toHaveBeenCalled();
  });
});

it('拒绝不匹配的已签回执；历史无仓库绑定记录只发起重新验收', async () => {
  const { task, worker } = fixture({ missingReceipt: true });
  const pool = { query: vi.fn(async () => ({ rows: [task] })) };
  const verifyHeadedCandidate = vi.fn(async () => true);
  const dispatch = vi.fn(async () => ({ status: 'not_found' }));
  const advanceAuthor = vi.fn(async () => true);
  const job = createRegisteredCodingQaJob({ isolated: () => false, dispatch, verifyHeadedCandidate, advanceAuthor });

  await directory.withSnapshot(snapshot, async () => {
    await expect(job(pool)).resolves.toMatchObject({ started: 1, unavailable: 0 });
    expect(dispatch.mock.calls.map(([input]) => input.action)).toEqual(['inspect', 'start']);
    expect(advanceAuthor).not.toHaveBeenCalled();

    Object.assign(task.result.coding_pathway_qa_failure, { repo, criteria_sha256: worker.criteria_sha256 });
    dispatch.mockReset().mockResolvedValue({ ...worker, run_id: id });
    await expect(job(pool)).resolves.toMatchObject({ started: 0, unavailable: 1 });
    expect(advanceAuthor).not.toHaveBeenCalled();
  });
});

it('Workspace 前台候选只在回执与候选重新鉴定后派发补件', async () => {
  const { task, worker } = fixture();
  const workspace = 'perfectuser21/zenithjoy-workspace';
  const workspaceUrl = `https://github.com/${workspace}/pull/${pr}`;
  task.payload.repo = 'zenithjoy-workspace';
  Object.assign(task.result.ship_candidate, { repo: workspace, pr_url: workspaceUrl });
  task.result.coding_pathway_stage_verification.pr_url = workspaceUrl;
  task.result.coding_pathway_qa_failure.repo = workspace;
  worker.repo = workspace;
  const pool = { query: vi.fn(async () => ({ rows: [task] })) };
  const verifyHeadedCandidate = vi.fn(async () => true);
  const dispatch = vi.fn(async () => worker);
  const advanceAuthor = vi.fn(async () => true);
  const job = createRegisteredCodingQaJob({ isolated: () => false, dispatch, verifyHeadedCandidate, advanceAuthor });
  await directory.withSnapshot(snapshot, async () => {
    await expect(job(pool)).resolves.toMatchObject({ started: 1, unavailable: 0 });
    expect(verifyHeadedCandidate).toHaveBeenCalledWith(pool, task,
      { repo: workspace, pr, base, head, url: workspaceUrl }, base);
    expect(advanceAuthor).toHaveBeenCalledWith({ pool, task,
      candidate: { repo: workspace, pr, base, head, url: workspaceUrl, headedCaseRepair: true }, dispatch });
    verifyHeadedCandidate.mockResolvedValue(false);
    dispatch.mockClear();
    advanceAuthor.mockClear();
    await expect(job(pool)).resolves.toMatchObject({ started: 0 });
    expect(dispatch).not.toHaveBeenCalled();
    expect(advanceAuthor).not.toHaveBeenCalled();
  });
});

it('F1 补件只复查相同来源、重试批次和运行，不按漂移或丢失的运行另起验收', async () => {
  const { task, worker } = fixture();
  const failure = task.result.coding_pathway_qa_failure;
  const digest = '9'.repeat(64);
  const pool = { query: vi.fn(async () => ({ rows: [task] })) };
  const dispatch = vi.fn(async () => ({ status:'not_found' }));
  const advanceAuthor = vi.fn(async () => true);
  const job = createRegisteredCodingQaJob({ isolated: () => false, dispatch,
    verifyHeadedCandidate: async () => true, advanceAuthor });
  failure.authority_digest = digest;
  failure.run_id = author.qaRunId([id,null,task.claimed_by,repo,pr,base,head,digest,worker.criteria_sha256,failure.retry]);
  await directory.withSnapshot(snapshot, async () => {
    await expect(job(pool)).resolves.toMatchObject({ started:0 });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({action:'inspect',
      candidate:expect.objectContaining({authority_digest:digest,retry:failure.retry})}));
    failure.authority_digest = '8'.repeat(64);
    await job(pool);
    failure.authority_digest = digest;
    failure.retry = '4321';
    await job(pool);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(advanceAuthor).not.toHaveBeenCalled();
  });
});
