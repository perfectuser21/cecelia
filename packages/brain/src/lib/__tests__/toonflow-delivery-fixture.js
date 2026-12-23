import { createHash } from 'node:crypto';
import { vi } from 'vitest';
import { verifyCodingDelivery } from '../coding-delivery-readback.js';
import { codingStageReceipt } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';
import { createCentralToonflowDeliveryJob } from '../central-toonflow-qa.js';

const repo = 'perfectuser21/zenithjoy-toonflow';
const api = `https://api.github.com/repos/${repo}`;
const hosted = `https://github.com/${repo}`;
const workflowPath = '.github/workflows/serverBuild.yml';
const runUrl = `${hosted}/actions/runs/123`;
const jobUrl = `${runUrl}/job/456`;
const head = 'c'.repeat(40);
const base = 'd'.repeat(40);
const pr = 17;
const mergeSha = 'e'.repeat(40);
const mergeTree = 'f'.repeat(40);
const branch = 'cp-toonflow-qa';
const taskId = 'eddbb3da-261e-4bea-b56b-8fac749a540f';
const runId = '5bda42e1-fa8d-4597-8923-a9e208d70642';
const otherId = 'a6ebef11-a9cd-4eed-8c19-e2a185efa2db';
const routingId = '34094787-486f-4184-9a24-046640d39e95';
const qaRunId = 'de9ed352-b872-4743-8e48-e34139c3478d';
const url = `https://github.com/${repo}/pull/${pr}`;

function candidateTask() {
  const result = codingStageReceipt(taskId);
  const source_revision = '2f87c854fe3e2fcda44ca86b46ede35aad3c46b7';
  Object.assign(result.coding_pathway_selection, { source_revision });
  Object.assign(result.ship_candidate, { repo, pr_url: url, pr_number: pr, head_sha: head });
  Object.assign(result.coding_pathway_stage_verification, { pr_url: url, head_sha: head, source_revision });
  return {
    id: taskId, status: 'in_progress', task_type: 'codex_dev', executor_kind: 'external-worker',
    claimed_by: result.ship_candidate.actor,
    payload: { repo: 'zenithjoy-toonflow', base_repo: repo, base_ref: 'refs/heads/master', map_scope: ['toonflow_managed_coding'],
      work_kind: 'coding_mutation', branch, base_sha: base, current_run_id: runId, routing_receipt_id: routingId },
    result,
  };
}

function github() {
  const native = {
    id: 123, run_attempt: 2, workflow_id: 414833911, path: workflowPath, event: 'pull_request', html_url: runUrl,
    repository: { full_name: repo }, head_repository: { full_name: repo }, head_sha: head, head_branch: branch,
    status: 'completed', conclusion: 'success',
    pull_requests: [{ number: pr, url: `${api}/pulls/${pr}`, head: { sha: head, ref: branch, repo: { url: api } },
      base: { sha: base, ref: 'master', repo: { url: api } } }],
  };
  const job = {
    id: 456, name: 'Toonflow PR regression', run_id: 123, run_attempt: 2, head_sha: head, status: 'completed',
    conclusion: 'success', html_url: jobUrl, check_run_url: `${api}/check-runs/456`,
  };
  const check = { id: 456, name: 'Toonflow PR regression', head_sha: head, status: 'completed', conclusion: 'success',
    html_url: jobUrl, details_url: jobUrl, app: { id: 15368 } };
  const pull = { number: pr, html_url: url, state: 'open', draft: false, merged: false,
    head: { sha: head, ref: branch, repo: { full_name: repo } },
    base: { sha: base, ref: 'master', repo: { full_name: repo } } };
  pull.head.repo.id = 1454083484;
  Object.assign(pull.base.repo, { id: 1454083484, default_branch: 'master' });
  const listed = [pull];
  const actor = { id: 150162294, login: 'perfectuser21' };
  const protection = {
    enforce_admins: { enabled: true }, required_conversation_resolution: { enabled: true },
    required_pull_request_reviews: { required_approving_review_count: 0 },
    allow_force_pushes: { enabled: false }, allow_deletions: { enabled: false },
    required_status_checks: { strict: true, checks: [{ context: 'Toonflow PR regression', app_id: 15368 }] },
  };
  const master = { ref: 'refs/heads/master', object: { type: 'commit', sha: base } };
  const commit = { sha: mergeSha, parents: [{ sha: base }] };
  const workflow = revision => ({ type: 'file', path: workflowPath, sha: 'a'.repeat(40),
    url: `${api}/contents/${workflowPath}?ref=${revision}`,
    html_url: `${hosted}/blob/${revision}/${workflowPath}` });
  const files = { base: workflow(base), head: workflow(head) };
  const paths = {
    actor: 'user',
    pull: `repos/${repo}/pulls/${pr}`,
    master: `repos/${repo}/git/ref/heads/master`,
    protection: `repos/${repo}/branches/master/protection`,
    merge: `repos/${repo}/pulls/${pr}/merge`,
    mergeCommit: `repos/${repo}/git/commits/${mergeSha}`,
    list: `repos/${repo}/actions/workflows/414833911/runs?head_sha=${head}&branch=${branch}&event=pull_request&per_page=1`,
    jobs: `repos/${repo}/actions/runs/123/attempts/2/jobs?per_page=100`,
    check: `repos/${repo}/check-runs/456`,
    pulls: `repos/${repo}/pulls?state=open&base=master&head=perfectuser21%3A${branch}&per_page=2`,
    baseWorkflow: `repos/${repo}/contents/${workflowPath}?ref=${base}`,
    headWorkflow: `repos/${repo}/contents/${workflowPath}?ref=${head}`,
  };
  const readGitHub = vi.fn(async (path, request) => {
    if (path === paths.merge && request?.method === 'PUT') {
      Object.assign(pull, { state: 'closed', merged: true, merged_at: '2026-12-05T00:00:00Z', merge_commit_sha: mergeSha });
      return { merged: true, sha: mergeSha };
    }
    if (path === paths.actor) return structuredClone(actor);
    if (path === paths.pull) return structuredClone(pull);
    if (path === paths.master) return structuredClone(master);
    if (path === paths.protection) return structuredClone(protection);
    if (path === paths.mergeCommit) return structuredClone(commit);
    if (path === paths.list) return { workflow_runs: [structuredClone(native)] };
    if (path === paths.jobs) return { total_count: 1, jobs: [structuredClone(job)] };
    if (path === paths.check) return structuredClone(check);
    if (path === paths.pulls) return structuredClone(listed);
    if (path === paths.baseWorkflow) return structuredClone(files.base);
    if (path === paths.headWorkflow) return structuredClone(files.head);
    throw new Error('unexpected GitHub request');
  });
  return { native, job, check, pull, listed, files, readGitHub, paths, actor, protection, master, commit };
}

function setup() {
  const task = candidateTask();
  const source = github();
  const control = { listed: [task], current: [task] };
  const pool = { query: vi.fn(async (sql, params) => {
    if (sql.startsWith("UPDATE tasks SET status = 'completed'")) {
      const [id, , , , recorded] = params;
      const snapshot = params.find(value => typeof value === 'string' && value.startsWith('{"coding_pathway_selection"'));
      const row = control.current[0];
      if (row?.id !== id || row.status !== 'in_progress' || JSON.stringify(row.result) !== snapshot || control.terminalRace) {
        return { rows: [] };
      }
      row.status = 'completed';
      row.claimed_by = null;
      row.result = { ...row.result, ...JSON.parse(recorded) };
      return { rows: [{ id, status: row.status, result: structuredClone(row.result) }] };
    }
    if (sql.includes('FROM work_routing_receipts')) return { rows: control.relayChildren ?? [] };
    if (sql.includes("status = 'in_progress'") && sql.includes("status = 'blocked'")) {
      const child = control.relayChildren?.[0];
      if (child?.id !== params[0] || child.status !== 'blocked') return { rows: [] };
      child.status = 'in_progress';
      return { rows: [{ id: child.id }] };
    }
    if (sql.startsWith("UPDATE tasks SET status = 'completed_no_pr'") || sql.startsWith("UPDATE tasks SET status = 'failed'")) {
      const child = control.relayChildren?.[0];
      if (child?.id !== params[0] || child.status !== 'in_progress') return { rows: [] };
      child.status = sql.includes("'completed_no_pr'") ? 'completed_no_pr' : 'failed';
      child.result = JSON.parse(params.find(value => typeof value === 'string' && value.startsWith('{"actor":"brain-toonflow-link-review"')));
      return { rows: [{ id: child.id, status: child.status, result: child.result }] };
    }
    if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked: !control.relayLockDenied }] };
    if (sql.includes("jsonb_set(result, '{toonflow_post_merge_relay}'")) {
      const [id, change, , snapshot] = params;
      const row = control.current[0];
      if (row?.id !== id || row.status !== 'completed' || JSON.stringify(row.result) !== snapshot) return { rows: [] };
      row.result.toonflow_post_merge_relay = JSON.parse(change);
      return { rows: [{ id }] };
    }
    if (sql.includes('UPDATE tasks')) {
      const [id, change, , , snapshot] = params;
      if (control.current.length !== 1 || control.current[0].id !== id
        || JSON.stringify(control.current[0].result) !== snapshot) return { rows: [] };
      Object.assign(control.current[0].result, JSON.parse(change));
      return { rows: [{ id, result: structuredClone(control.current[0].result) }] };
    }
    return { rows: structuredClone(sql.includes('ORDER BY CASE') ? control.listed : control.current) };
  }) };
  pool.connect = vi.fn(async () => ({ query: pool.query, release: vi.fn() }));
  const verifyRoute = vi.fn(async () => {});
  const dispatchQa = vi.fn();
  const afterCompletion = vi.fn(async () => ({ relayed: true, relay: { skipped: [] } }));
  const readDelivery = vi.fn(async args => {
    if (args[0] === 'pr' && args[2] === url) return [{ name: 'Toonflow PR regression', bucket: 'pass' }];
    if (args[1] === `repos/${repo}/compare/${mergeSha}...master`) return { status: 'ahead', ancestor: mergeSha };
    if (args[1] === `repos/${repo}/commits/${mergeSha}`) return { base };
    throw new Error('unexpected delivery lookup');
  });
  const verifyDelivery = (task, pull) => verifyCodingDelivery(task, pull, readDelivery);
  const options = { verifyDelivery, verifyRoute, dispatchQa, afterCompletion, readGitHub: source.readGitHub, env: { NODE_ENV: 'production' } };
  return { ...source, readDelivery, task, control, pool, verifyRoute, dispatchQa, afterCompletion, options,
    run: createCentralToonflowDeliveryJob(options) };
}

function recordReview(task) {
  const { coding_pathway_selection: selection, coding_pathway_stage_verification: stage } = task.result;
  const digest = 'a'.repeat(64);
  const evidence = selection.acceptance.map(criterion => stage.pending_criteria.includes(criterion)
    ? { criterion, pending: 'after_merge' }
    : { criterion, input_sha256: digest, base: { observation: 'failed', sha256: digest },
      head: { observation: 'passed', sha256: digest } });
  task.result.independent_e2e = {
    schema_version: 'poteto-independent-e2e/v1', task_id: task.id, repo, pr, base, head,
    development_actor: task.claimed_by, development_run_id: runId, qa_run_id: qaRunId, qa_actor: 'qa:separate',
    playbook: selection.playbook, source_revision: selection.source_revision, verdict: 'PASS', evidence,
    codex: { base: { thread_id: otherId, events_sha256: digest, verdict: 'FAIL' },
      head: { thread_id: routingId, events_sha256: digest, verdict: 'PASS' } },
  };
}

function closePull(f, recorded = true) {
  recordReview(f.task);
  Object.assign(f.pull, { state: 'closed', merged: true, merged_at: '2026-12-05T00:00:00Z', merge_commit_sha: mergeSha });
  f.commit.tree = { sha: mergeTree };
  if (recorded) {
    f.task.result.ship_terminal = { schema_version: 1, task_id: taskId, actor: f.task.claimed_by, repo,
      pr_number: pr, pr_url: url, head_sha: head, pr_state: 'MERGED', merge_sha: mergeSha,
      pending_criteria: f.task.result.coding_pathway_stage_verification.pending_criteria };
  }
}

function recordPostQa(f) {
  closePull(f);
  const result = f.task.result;
  const stage = result.coding_pathway_stage_verification;
  const hash = value => createHash('sha256').update(value).digest('hex');
  const cases = stage.pending_criteria.map((criterion, index) => ({ criterion,
    observation: 'exit=0', case_id: 'fixture-after-merge', sha256: hash(criterion), case_pin: { kind: 'sha256', value: hash('fixture') },
    ref: `urn:cecelia:poteto-post-merge:${taskId}:${mergeSha}:${index + 1}` }));
  result.toonflow_post_merge_verification = { schema_version: 'poteto-toonflow-post-merge/v1',
    task_id: taskId, repo, pr, base, head, development_run_id: runId, development_actor: f.task.claimed_by,
    playbook: stage.playbook, source_revision: stage.source_revision, merge_sha: mergeSha, merge_tree: mergeTree,
    pre_merge_run_id: qaRunId,
    qa_run_id: '714e091f-f8cb-4a9a-9c87-fb5cdc7140a8', qa_actor: 'qa:separate', input_sha256: hash('input'),
    codex: { verdict: 'PASS', thread_id: '9d511ce1-03ac-4243-8854-d3095b049d43', events_sha256: hash('native') },
    evidence: cases,
  };
  result.ship_candidate.evidence.push(...cases.map(({ ref, sha256 }) => ({ path: ref, sha256 })));
  const { pending_criteria, stage: stageName, ...bound } = stage;
  result.coding_pathway_verification = { ...bound, verdict: 'pass',
    evidence: [...stage.evidence, ...cases.map(({ criterion, ref, sha256 }) => ({ criterion, ref, sha256 }))] };
}

export { repo, head, base, pr, mergeSha, mergeTree, branch, taskId, runId, otherId, url, github, setup, recordReview, closePull, recordPostQa };

export function shipping() {
  const f = setup();
  f.commit.tree = { sha: mergeTree };
  const result = f.task.result;
  delete result.coding_pathway_stage_verification;
  result.coding_pathway_selection.acceptance = ['原用例通过'];
  const sha256 = 'a'.repeat(64);
  Object.assign(result.ship_candidate, {
    current_run_id: runId, facts: ['原用例通过'], recorded_at: '2026-12-05T00:00:00Z',
    evidence: [{ path: '/fixture/independent.json', sha256, command: 'node --test', result: 'PASS',
      verifier: 'codex:reviewer', head_sha: head }],
    dod_evidence: { 原用例通过: sha256 },
  });
  return f;
}
