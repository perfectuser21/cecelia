import { expect, it, vi } from 'vitest';
import author from '../../scripts/fleet-worker/qa-author-contract.cjs';
import { directory } from '../execution-directory/directory.js';
import { codingStageReceipt } from '../routes/__tests__/helpers/coding-pathway-receipt.js';
import * as source from '../f1-authority-source/source.js';
import { advanceRegisteredQaAuthor } from './registered-qa-author.js';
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

async function completedAuthor({ digest, current = digest, drift = false, retry = '1234' }) {
  const { task, worker } = fixture();
  const failure = task.result.coding_pathway_qa_failure;
  failure.retry = retry;
  if (digest) {
    failure.authority_digest = digest;
    const seed = [id, null, task.claimed_by, repo, pr, base, head, digest, worker.criteria_sha256];
    if (retry) seed.push(retry);
    worker.run_id = failure.run_id = author.qaRunId(seed);
    worker.authority_digest = digest;
  }
  const original = structuredClone(failure);
  const binding = author.authorBinding(task);
  const pool = { query: async () => ({ rows: [task] }) };
  const dispatch = vi.fn(async ({ candidate, action }) => {
    if (candidate.phase === 'case-author') {
      return { ...binding, phase: candidate.phase, status: 'exited', exit_code: 0, signal: null,
        run_id: author.authorRunId(task, binding, 0), head: drift ? base : head };
    }
    if (candidate.retry === retry || (!retry && !candidate.retry)) return worker;
    return { status: action === 'inspect' ? 'not_found' : 'accepted' };
  });
  const read = vi.spyOn(source, 'readF1AuthorityForTask').mockResolvedValue(current ? { digest: current } : null);
  try {
    const job = createRegisteredCodingQaJob({ isolated: () => false, dispatch, verifyHeadedCandidate: async () => true,
      advanceAuthor: input => advanceRegisteredQaAuthor({ ...input, ensure: async () => ({ status: 'completed' }) }) });
    const result = await directory.withSnapshot(snapshot, () => job(pool));
    expect(failure).toEqual(original);
    const calls = dispatch.mock.calls.map(([{ candidate, action }]) => ({ candidate, action }));
    expect(calls[1].candidate.phase).toBe('case-author');
    expect(calls[1].candidate).not.toHaveProperty('authority_digest');
    expect(calls[1].candidate).not.toHaveProperty('retry');
    return { result, calls, reads: read.mock.calls.length };
  } finally {
    read.mockRestore();
  }
}

it.each([['1234', '1235'], [null, '1']])('F1 补件完成后正式查询和启动恢复已核验来源，重试号从 %s 递增', async (retry, next) => {
  const digest = '9'.repeat(64);
  const { result, calls } = await completedAuthor({ digest, retry });
  expect(result).toMatchObject({ started: 1, unavailable: 0 });
  const candidate = { repo, pr, base, head, url, headedCaseRepair: true, retry: next, authority_digest: digest };
  expect(calls.slice(2)).toEqual([{ action: 'inspect', candidate }, { action: 'start', candidate }]);
});

it.each([{ current: '8'.repeat(64) }, { current: null }, { drift: true }])(
  '原来源失效或作者回执身份漂移后禁止发起正式重试 %j', async options => {
    const { result, calls } = await completedAuthor({ digest: '9'.repeat(64), ...options });
    expect(result.started).toBe(0);
    expect(calls).toHaveLength(2);
  });

it('无来源的补件继续沿用原重试身份', async () => {
  const { result, calls, reads } = await completedAuthor({});
  expect(result.started).toBe(1);
  expect(reads).toBe(0);
  expect(calls).toHaveLength(4);
  for (const { candidate } of calls) expect(candidate).not.toHaveProperty('authority_digest');
});

it('缺件回执中的来源与原运行不一致时不派发作者', async () => {
  const { task, worker } = fixture();
  const failure = task.result.coding_pathway_qa_failure;
  failure.authority_digest = '9'.repeat(64);
  worker.run_id = failure.run_id = author.qaRunId([id, null, task.claimed_by, repo, pr, base, head,
    failure.authority_digest, worker.criteria_sha256, failure.retry]);
  worker.authority_digest = '8'.repeat(64);
  const pool = { query: async () => ({ rows: [task] }) };
  const advanceAuthor = vi.fn(async () => true);
  const job = createRegisteredCodingQaJob({ isolated: () => false, dispatch: async () => worker,
    verifyHeadedCandidate: async () => true, advanceAuthor });
  const result = await directory.withSnapshot(snapshot, () => job(pool));
  expect(result).toMatchObject({ started: 0, unavailable: 1 });
  expect(advanceAuthor).not.toHaveBeenCalled();
});

it('普通 Cecelia 旧失败保留，不再触发测试草稿作者或另一次派发', async () => {
  const { task } = fixture();
  const result = task.result;
  const original = structuredClone(result.coding_pathway_qa_failure);
  result.coding_pathway_stage_verification.pending_criteria = [];
  result.coding_pathway_selection.acceptance = result.coding_pathway_selection.acceptance.slice(0, 1);
  const pool = { query: vi.fn(async () => ({ rows: [task] })) };
  const dispatch = vi.fn(async () => ({ status: 'not_found' }));
  const advanceAuthor = vi.fn();
  const job = createRegisteredCodingQaJob({ isolated: () => false, dispatch,
    verifyHeadedCandidate: async () => true, advanceAuthor });
  await directory.withSnapshot(snapshot, async () => {
    await expect(job(pool)).resolves.toMatchObject({ started: 0, unavailable: 0 });
    expect(advanceAuthor).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(result.coding_pathway_qa_failure).toEqual(original);
  });
});

it.each([[[]], [['候选验证、主线读回。不外发。']]])('Workspace 旧失败不转交草稿，也不重试 %j', async pending => {
  const { task } = fixture();
  const workspace = 'perfectuser21/zenithjoy-workspace';
  task.payload.repo = 'zenithjoy-workspace';
  const result = task.result;
  const pr_url = 'https://github.com/' + workspace + '/pull/' + pr;
  Object.assign(result.ship_candidate, { repo: workspace, pr_url });
  Object.assign(result.coding_pathway_stage_verification, { pr_url, pending_criteria: pending });
  const selection = result.coding_pathway_selection;
  selection.acceptance = [selection.acceptance[0], ...pending];
  Object.assign(result.coding_pathway_qa_failure, { repo: workspace, criteria_sha256: author.criteriaDigest(selection.acceptance) });
  const original = structuredClone(result);
  const dispatch = vi.fn(async () => ({ status: 'not_found' }));
  const advanceAuthor = vi.fn();
  const job = createRegisteredCodingQaJob({ isolated: () => false, dispatch,
    verifyHeadedCandidate: async () => true, advanceAuthor });
  const pool = { query: vi.fn(async () => ({ rows: [task] })) };
  await directory.withSnapshot(snapshot, async () => {
    await expect(job(pool)).resolves.toMatchObject({ started: 0, unavailable: 0 });
    expect(advanceAuthor).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(result).toEqual(original);
  });
});
