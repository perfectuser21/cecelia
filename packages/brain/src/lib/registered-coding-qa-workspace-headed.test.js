import { expect, it } from 'vitest';
import author from '../../scripts/fleet-worker/qa-author-contract.cjs';
import { matchesAuthorPull } from '../../scripts/fleet-worker/poteto-qa-registrar.mjs';
import { codingStageReceipt } from '../routes/__tests__/helpers/coding-pathway-receipt.js';

const repo = 'perfectuser21/cecelia';
const initialBase = '1'.repeat(40);
const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const runId = 'd09661c2-9052-47bd-8d6f-5c64dfab2b9d';
const id = '26cb14ce-67af-4212-ba66-d57feeca7409';
const pr = 41;
const url = `https://github.com/${repo}/pull/${pr}`;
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

function workspaceFixture() {
  const { task, worker } = fixture();
  const workspaceRepo = 'perfectuser21/zenithjoy-workspace';
  task.payload.repo = 'zenithjoy-workspace';
  Object.assign(task.result.ship_candidate, {
    repo: workspaceRepo, pr_url: `https://github.com/${workspaceRepo}/pull/${pr}`,
  });
  task.result.coding_pathway_qa_failure.repo = workspaceRepo;
  worker.repo = workspaceRepo;
  return { task, worker, workspaceRepo };
}

it('合法 Workspace 前台任务按失败回执的完整候选身份建立独立作者绑定', () => {
  const { task, worker, workspaceRepo } = workspaceFixture();
  expect(author.authorBinding(task)).toMatchObject({
    task_id: id, repo: workspaceRepo, pr, base, head,
    development_run_id: null, failed_qa_run_id: runId,
    criteria_sha256: worker.criteria_sha256,
  });
});

it('Workspace 身份任一字段不一致时拒绝作者绑定', () => {
  const { task } = workspaceFixture();
  for (const mutate of [
    t => { t.payload.repo = [t.payload.repo]; },
    t => { t.result.ship_candidate.repo = 'perfectuser21/cecelia'; },
    t => { t.result.coding_pathway_qa_failure.repo = 'perfectuser21/cecelia'; },
    t => { t.result.ship_candidate.head_sha = 'c'.repeat(40); },
    t => { t.result.ship_candidate.actor = 'other'; },
    t => { t.result.coding_pathway_qa_failure.criteria_sha256 = '0'.repeat(64); },
  ]) {
    const changed = structuredClone(task);
    mutate(changed);
    expect(author.authorBinding(changed)).toBeNull();
  }
});

it('Workspace 补件复核只接受原仓库、原分支和原候选', () => {
  const { task, workspaceRepo } = workspaceFixture();
  const binding = { repo: workspaceRepo, pr, base, head };
  const pull = { ...binding, state: 'OPEN', merged: false,
    base_ref: 'refs/heads/main', head_ref: task.payload.branch };
  expect(matchesAuthorPull(task, binding, pull)).toBe(true);
});

it('Workspace 补件复核拒绝错误仓库、分支和候选', () => {
  const { task, workspaceRepo } = workspaceFixture();
  const binding = { repo: workspaceRepo, pr, base, head };
  const pull = { ...binding, state: 'OPEN', merged: false,
    base_ref: 'refs/heads/main', head_ref: task.payload.branch };
  for (const changed of [
    { ...pull, repo: 'perfectuser21/cecelia' },
    { ...pull, head_ref: 'cp-other' },
    { ...pull, base_ref: 'refs/heads/other' },
    { ...pull, head: 'c'.repeat(40) },
    { ...pull, base: 'c'.repeat(40) },
  ]) expect(matchesAuthorPull(task, binding, changed)).toBe(false);
});


it('变更验收基线产生新的作者身份', () => {
  const { task } = workspaceFixture();
  const previous = author.authorBinding(task);
  task.result.coding_pathway_qa_failure.base = 'c'.repeat(40);
  expect(author.authorBinding(task).author_task_id).not.toBe(previous.author_task_id);
});
