import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { codingStageReceipt } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';
import { codingPathwayCompletionError, codingPathwayMutationError } from '../coding-pathway-completion.js';
import { buildTerminalUpdate } from '../task-terminal.js';
import { createCentralToonflowQaJob, verifyToonflowNativeRegression } from '../central-toonflow-qa.js';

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
const { privateKey, publicKey } = generateKeyPairSync('ed25519');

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
  const statuses = [];
  const context = 'poteto/independent-e2e-v1';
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
    statuses: `repos/${repo}/commits/${head}/statuses?per_page=100`,
    publish: `repos/${repo}/statuses/${head}`,
    list: `repos/${repo}/actions/workflows/414833911/runs?head_sha=${head}&branch=${branch}&event=pull_request&per_page=1`,
    jobs: `repos/${repo}/actions/runs/123/attempts/2/jobs?per_page=100`,
    check: `repos/${repo}/check-runs/456`,
    pulls: `repos/${repo}/pulls?state=open&base=master&head=perfectuser21%3A${branch}&per_page=2`,
    baseWorkflow: `repos/${repo}/contents/${workflowPath}?ref=${base}`,
    headWorkflow: `repos/${repo}/contents/${workflowPath}?ref=${head}`,
  };
  const readGitHub = vi.fn(async (path, request) => {
    if (path === paths.statuses) return structuredClone(statuses);
    if (path === paths.publish && request?.method === 'POST') {
      const status = { ...request.body, id: statuses.length + 1, creator: structuredClone(actor) };
      statuses.unshift(status);
      return status;
    }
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
  return { native, job, check, pull, listed, files, readGitHub, paths, actor, protection, master, commit, statuses, context };
}

function setup() {
  const task = candidateTask();
  const source = github();
  const control = { listed: [task], current: [task], worker: 'not_found' };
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
  const verifyPull = vi.fn(async () => true);
  const dispatchQa = vi.fn(async ({ action }) => {
    if (action === 'inspect') return { status: control.worker };
    control.worker = 'running';
    return { status: 'accepted', run_id: qaRunId };
  });
  const afterCompletion = vi.fn(async () => ({ relayed: true, relay: { skipped: [] } }));
  const options = { verifyRoute, verifyPull, dispatchQa, afterCompletion, publicKey, readGitHub: source.readGitHub, env: { NODE_ENV: 'production' } };
  return { ...source, task, control, pool, verifyRoute, verifyPull, dispatchQa, afterCompletion, options,
    run: createCentralToonflowQaJob(options) };
}

function signTask(task) {
  const { coding_pathway_selection: selection, coding_pathway_stage_verification: stage } = task.result;
  const digest = 'a'.repeat(64);
  const evidence = selection.acceptance.map(criterion => stage.pending_criteria.includes(criterion)
    ? { criterion, pending: 'after_merge' }
    : { criterion, input_sha256: digest, base: { observation: 'failed', sha256: digest },
      head: { observation: 'passed', sha256: digest } });
  const body = Buffer.from(JSON.stringify({
    schema_version: 'poteto-independent-e2e/v1', task_id: task.id, repo, pr, base, head,
    development_actor: task.claimed_by, development_run_id: runId, qa_run_id: qaRunId, qa_actor: 'qa:separate',
    playbook: selection.playbook, source_revision: selection.source_revision, verdict: 'PASS', evidence,
    codex: { base: { thread_id: otherId, events_sha256: digest, verdict: 'FAIL' },
      head: { thread_id: routingId, events_sha256: digest, verdict: 'PASS' } },
  }));
  task.result.independent_e2e = { body: body.toString('base64url'), signature: sign(null, body, privateKey).toString('base64url') };
}

function sealTask(task) {
  signTask(task);
  task.result.toonflow_coding_qa_verified = {
    task_id: task.id, repo, pr_url: url, base, head, run_id: runId, signature: task.result.independent_e2e.signature,
  };
}

function closePull(f, recorded = true) {
  sealTask(f.task);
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
  const body = Buffer.from(JSON.stringify({ schema_version: 'poteto-toonflow-post-merge/v1',
    task_id: taskId, repo, pr, base, head, development_run_id: runId, development_actor: f.task.claimed_by,
    playbook: stage.playbook, source_revision: stage.source_revision, merge_sha: mergeSha, merge_tree: mergeTree,
    pre_merge_signature_sha256: hash(result.independent_e2e.signature),
    qa_run_id: '714e091f-f8cb-4a9a-9c87-fb5cdc7140a8', qa_actor: 'qa:separate', input_sha256: hash('input'),
    codex: { verdict: 'PASS', thread_id: '9d511ce1-03ac-4243-8854-d3095b049d43', events_sha256: hash('native') },
    evidence: cases,
  }));
  result.toonflow_post_merge_verification = { body: body.toString('base64url'),
    signature: sign(null, body, privateKey).toString('base64url') };
  result.ship_candidate.evidence.push(...cases.map(({ ref, sha256 }) => ({ path: ref, sha256 })));
  const { pending_criteria, stage: stageName, ...bound } = stage;
  result.coding_pathway_verification = { ...bound, verdict: 'pass',
    evidence: [...stage.evidence, ...cases.map(({ criterion, ref, sha256 }) => ({ criterion, ref, sha256 }))] };
}

describe('中央 Toonflow 后置独立签发后的终态', () => {
  it('没有活跃 Watchdog 也能从 MERGED_PENDING 推进到 completed，且只传一棒', async () => {
    const f = setup();
    recordPostQa(f);
    expect(f.task.status).toBe('in_progress');
    await f.run(f.pool);
    expect(f.task.status).toBe('completed');
    expect(f.task.result.ship_terminal).toMatchObject({ merge_sha: mergeSha, pending_criteria: [] });
    expect(f.task.result.handoff).toMatchObject({ task_id: taskId, verdict: 'PASS', artifacts: { pr_urls: [url] } });
    await f.run(f.pool);
    expect(f.dispatchQa).not.toHaveBeenCalled();
    expect(f.afterCompletion).toHaveBeenCalledTimes(1);
  });

  it('保留已记录的原下一棒和交接语义，接棒确认后才移出重放范围', async () => {
    const f = setup();
    recordPostQa(f);
    const previous = { schema_version: 1, task_id: taskId, title: '保留的原交接', verdict: 'PASS',
      created_at: '2026-12-04T12:00:00Z', session_id: 'original-owner',
      done: ['候选阶段已核验'], not_done: ['后续发布由下一棒处理'],
      next_steps: [
        { kind: 'dispatch_headless', title: '验证发布配置', task_type: 'data', detail: '依据真实回执' },
        { kind: 'decision', title: '确认发布时窗', detail: '保留原决定' },
      ], artifacts: { branch: 'cp-original', pr_urls: ['https://github.com/perfectuser21/cecelia/pull/10'] } };
    f.task.result.handoff = structuredClone(previous);
    await f.run(f.pool);
    expect(f.task.result.handoff).toMatchObject({ ...previous, done: expect.arrayContaining(previous.done),
      artifacts: { ...previous.artifacts, pr_urls: [...previous.artifacts.pr_urls, url] } });
    expect(f.task.result.toonflow_post_merge_relay?.state).toBe('pending');
    expect(f.afterCompletion).not.toHaveBeenCalled();
    await f.run(f.pool);
    expect(f.task.result.toonflow_post_merge_relay?.state).toBe('delivered');
    expect(f.afterCompletion).toHaveBeenCalledTimes(1);
  });

  it('合并后沿用冻结的下一棒，读回子任务前保持待交接', async () => {
    const f = setup();
    recordPostQa(f);
    f.task.description = '补充贡献指南。结单时请自动登记下一棒，负责核对贡献指南链接。';
    const nextSteps = [{ kind: 'dispatch_headless', title: '核对贡献指南链接', detail: '核对合并后的链接并输出报告' }];
    f.task.result.coding_pathway_prep_prd = {
      schema_version: 1, task_id: f.task.id, actor: f.task.claimed_by,
      run_id: f.task.payload.current_run_id, prd: '补充贡献指南，保留现有路径并验收链接。', next_steps: nextSteps,
    };
    await f.run(f.pool);
    expect(f.task.status).toBe('completed');
    expect(f.task.result.handoff.next_steps).toEqual(nextSteps);
    await f.run(f.pool);
    expect(f.task.result.toonflow_post_merge_relay.state).toBe('pending');
    f.control.relayChildren = [{ source_id: `handoff:${taskId}:0` }];
    await f.run(f.pool);
    expect(f.task.result.toonflow_post_merge_relay.state).toBe('delivered');
    await f.run(f.pool);
    expect(f.afterCompletion).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['#验证你的改动', 'completed_no_pr', 'passed'],
    ['#不存在的章节', 'failed', 'failed'],
    ['./DELETED.md#验证你的改动', 'failed', 'failed'],
    ['https://external.invalid/#验证你的改动', 'failed', 'failed'],
    ['#测试', 'failed', 'failed', '<!--\n## 测试\n-->'],
    ['#测试', 'completed_no_pr', 'passed', '## [测试](README.md)'],
  ])('合并后复核子任务走固定 GitHub 核验并保存 %s 的报告', async (target, status, linkStatus, heading = '## 验证你的改动') => {
    const f = setup();
    recordPostQa(f);
    f.task.description = '补充贡献指南。结单时请自动登记下一棒，负责核对贡献指南链接。';
    const nextSteps = [{ kind: 'dispatch_headless', title: '核对贡献指南链接', detail: '核对合并后的链接并输出报告',
      link_review: { labels: ['验证你的改动'] } }];
    f.task.result.coding_pathway_prep_prd = {
      schema_version: 1, task_id: f.task.id, actor: f.task.claimed_by,
      run_id: f.task.payload.current_run_id, prd: '补充贡献指南，保留现有路径并验收链接。', next_steps: nextSteps,
    };
    await f.run(f.pool);
    expect(f.task.status).toBe('completed');
    expect(f.task.result.handoff.next_steps).toEqual(nextSteps);

    f.control.relayChildren = [{ source_id: `handoff:${taskId}:0`, id: otherId, status: 'blocked',
      task_type: 'data', blocked_reason: 'toonflow_link_review_pending' }];
    await f.run(f.pool);
    expect(f.task.result.toonflow_post_merge_relay.state).toBe('pending');
    expect(f.control.relayChildren[0].status).toBe('blocked');

    const path = `repos/${repo}/contents/CONTRIBUTING.md?ref=${mergeSha}`;
    const githubRequest = f.readGitHub.getMockImplementation();
    const body = Buffer.from(`[验证你的改动](${target})\n\n${heading}\n开发检查。`);
    const sha = createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex');
    f.readGitHub.mockImplementation((requested, options) => {
      if (requested === `repos/${repo}/git/trees/${mergeTree}`) return {
        sha: mergeTree, truncated: false, tree: [{ path: 'CONTRIBUTING.md', type: 'blob', mode: '100644', sha }],
      };
      if (requested === path) return { type: 'file', path: 'CONTRIBUTING.md', encoding: 'base64',
        sha, size: body.length, content: body.toString('base64') };
      return githubRequest(requested, options);
    });
    await f.run(f.pool);
    expect(f.task.result.toonflow_post_merge_relay.state).toBe('delivered');
    expect(f.control.relayChildren[0]).toMatchObject({ status, result: { actor: 'brain-toonflow-link-review', link_review: {
      merge_sha: mergeSha, merge_tree: mergeTree, source_blob: sha,
      checks: [{ label: '验证你的改动', status: linkStatus }],
    } } });
    await f.run(f.pool);
    expect(f.afterCompletion).toHaveBeenCalledTimes(2);
  });

  it('普通结单和改写交接不会越过待接棒收口', async () => {
    const f = setup();
    recordPostQa(f);
    expect(codingPathwayCompletionError(f.task, 'completed')).toMatchObject({
      code: 'TOONFLOW_POST_MERGE_COMPLETION_RESERVED',
    });
    expect(() => buildTerminalUpdate(taskId, 'completed', {
      codingMergeProof: { prUrl: url, headSha: head }, durablePostMerge: true,
    })).toThrow('toonflow_post_merge_relay_required');
    await f.run(f.pool);
    expect(codingPathwayMutationError(f.task, { handoff: { ...f.task.result.handoff, next_steps: ['改交接'] } }))
      .toMatchObject({ code: 'TOONFLOW_POST_MERGE_RELAY_PENDING' });
  });

  it('中央进程中断重启后重放，部分失败保留原棒，全部确认后停止', async () => {
    const f = setup();
    recordPostQa(f);
    await f.run(f.pool);
    expect(f.task.status).toBe('completed');
    const nextWorker = createCentralToonflowQaJob(f.options);
    f.afterCompletion.mockRejectedValueOnce(new Error('接棒进程中断'))
      .mockResolvedValueOnce({ relayed: true, relay: { skipped: [{ kind: 'dispatch_headless', error: 'database unavailable' }] } });
    await nextWorker(f.pool);
    expect(f.task.result.toonflow_post_merge_relay?.state).toBe('pending');
    await nextWorker(f.pool);
    expect(f.task.result.toonflow_post_merge_relay?.state).toBe('pending');
    await nextWorker(f.pool);
    expect(f.task.result.toonflow_post_merge_relay?.state).toBe('delivered');
    await nextWorker(f.pool);
    expect(f.afterCompletion).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['已换头', f => { f.task.result.ship_candidate.head_sha = base; }],
    ['已换原运行', f => { f.task.payload.current_run_id = otherId; }],
    ['交接被改写', f => { f.task.result.handoff.next_steps.push({ kind: 'dispatch_headless', title: '错误下一棒' }); }],
    ['其他进程持有原单锁', f => { f.control.relayLockDenied = true; }],
  ])('%s 时不能重放接棒', async (_reason, mutate) => {
    const f = setup();
    recordPostQa(f);
    await f.run(f.pool);
    mutate(f);
    await f.run(f.pool);
    expect(f.task.result.toonflow_post_merge_relay?.state).toBe('pending');
    expect(f.afterCompletion).not.toHaveBeenCalled();
  });

  it.each([
    ['签名损坏', f => { f.task.result.toonflow_post_merge_verification.signature = 'wrong'; }],
    ['写回证据与签名不符', f => { f.task.result.coding_pathway_verification.evidence[1].sha256 = 'b'.repeat(64); }],
    ['实际合并树变化', f => { f.commit.tree.sha = head; }],
    ['旧基线', f => { f.pull.base.sha = head; }],
    ['CAS 竞争', f => { f.control.terminalRace = true; }],
  ])('出现%s 保留原任务且不传棒', async (_reason, mutate) => {
    const f = setup();
    recordPostQa(f);
    mutate(f);
    await f.run(f.pool);
    expect(f.task.status).toBe('in_progress');
    expect(f.afterCompletion).not.toHaveBeenCalled();
  });
});

describe('中央 Toonflow 合并后 QA', () => {
  it.each([true, false])('真实 squash 后签发一次，已有合并事实=%s', async recorded => {
    const f = setup();
    closePull(f, recorded);
    expect(await f.run(f.pool)).toMatchObject({ started: 1 });
    expect(await f.run(f.pool)).toMatchObject({ started: 0, observed: 1 });
    expect(f.dispatchQa.mock.calls.map(([request]) => request.action)).toEqual(['inspect', 'start', 'inspect']);
    for (const [request] of f.dispatchQa.mock.calls) {
      expect(request.task.result.ship_terminal).toMatchObject({ pr_state: 'MERGED', merge_sha: mergeSha });
      expect(request.candidate).toMatchObject({ repo, pr, base, head, phase: 'post-merge',
        merge_sha: mergeSha, merge_tree: mergeTree });
    }
    expect(f.readGitHub.mock.calls.filter(([, request]) => request)).toHaveLength(0);
  });

  it.each([
    ['未合并', f => { f.pull.merged = false; }],
    ['GitHub 基线变化', f => { f.pull.base.sha = head; }],
    ['GitHub 候选变化', f => { f.pull.head.sha = base; }],
    ['错误的 squash 树', f => { f.commit.tree.sha = 'broken'; }],
    ['原任务已结单', f => { f.task.status = 'completed'; }],
    ['已有后置签名', f => { f.task.result.toonflow_post_merge_verification = { committed: true }; }],
    ['缺少签名', f => { delete f.task.result.independent_e2e; }],
    ['无受保护源授权', f => { f.task.payload.map_scope = ['toonflow_bootstrap']; }],
    ['合并记录与前置 DoD 不一致', f => { f.task.result.ship_terminal.pending_criteria = []; }],
  ])('拒绝%s', async (_reason, mutate) => {
    const f = setup();
    closePull(f);
    mutate(f);
    expect(await f.run(f.pool)).toMatchObject({ started: 0 });
    expect(f.dispatchQa).not.toHaveBeenCalled();
  });

  it('原运行已退出且看护未记录终态时，已合并事实仍可触发后置验收', async () => {
    const f = setup();
    closePull(f, false);
    const verifyShipping = vi.fn(async () => ({ mode: 'held', code: 'TOONFLOW_SHIPPING_RUN_UNCONFIRMED' }));
    const run = createCentralToonflowQaJob({ ...f.options, verifyShipping });
    expect(await run(f.pool)).toMatchObject({ started: 1 });
    expect(verifyShipping).toHaveBeenCalledTimes(1);
    expect(f.readGitHub.mock.calls.every(([, request]) => request?.method == null)).toBe(true);
    expect(f.dispatchQa).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'start', candidate: expect.objectContaining({ phase: 'post-merge', merge_sha: mergeSha }),
    }));
  });

  it('启动前再次核验，原单发生变化就保留原运行', async () => {
    const f = setup();
    closePull(f);
    f.dispatchQa.mockImplementationOnce(async () => {
      f.task.result.toonflow_post_merge_verification = { committed: true };
      return { status: 'not_found' };
    });
    expect(await f.run(f.pool)).toMatchObject({ started: 0 });
    expect(f.dispatchQa).toHaveBeenCalledTimes(1);
  });

  it('已签名确认原进程组消失时，只预约一次新运行并保留两次失败证据', async () => {
    const f = setup();
    closePull(f);
    const retryRun = '387c9d21-a643-42f0-8f37-52f02fccfcec';
    const lost = { status: 'exited', exit_code: null, signal: null, interruption: 'supervisor_lost', run_id: qaRunId };
    let retryStatus = 'not_found';
    f.dispatchQa.mockImplementation(async ({ action, candidate }) => {
      if (candidate.retry !== '1') return lost;
      if (action === 'start') { retryStatus = 'running'; return { status: 'accepted', run_id: retryRun }; }
      return { status: retryStatus, exit_code: 1, run_id: retryRun };
    });

    expect(await f.run(f.pool)).toMatchObject({ observed: 1 });
    expect(f.task.result.toonflow_post_merge_qa_retry).toMatchObject({ attempt: 1, failed_run_id: qaRunId,
      task_id: taskId, development_run_id: runId, repo, pr, base, head, merge_sha: mergeSha, merge_tree: mergeTree });
    expect(await f.run(f.pool)).toMatchObject({ started: 1 });
    expect(await f.run(f.pool)).toMatchObject({ observed: 1 });
    retryStatus = 'exited';
    await f.run(f.pool);
    await f.run(f.pool);
    expect(f.task.status).toBe('in_progress');
    expect(f.task.result.toonflow_post_merge_qa_failure).toMatchObject({ run_id: qaRunId, interruption: 'supervisor_lost' });
    expect(f.task.result.toonflow_post_merge_qa_retry.failure).toMatchObject({ run_id: retryRun, exit_code: 1 });
    expect(f.dispatchQa.mock.calls.filter(([request]) => request.action === 'start')).toHaveLength(1);
  });

  it.each([{ exit_code: null, signal: null }, { exit_code: null, signal: 'SIGTERM' }, { exit_code: 78, signal: null }])(
    '缺恢复凭证的退出 %j 只留痕', async exit => {
      const f = setup();
      closePull(f);
      f.dispatchQa.mockResolvedValue({ status: 'exited', run_id: qaRunId, ...exit });
      await f.run(f.pool);
      await f.run(f.pool);
      expect(f.task.result.toonflow_post_merge_qa_retry).toBeUndefined();
      expect(f.dispatchQa.mock.calls.every(([request]) => request.action === 'inspect')).toBe(true);
    },
  );

  it('留存签名 Worker 退出失败，不再重复查询且不完成任务', async () => {
    const f = setup();
    closePull(f);
    f.dispatchQa.mockResolvedValue({ status: 'exited', exit_code: 78, run_id: qaRunId });
    expect(await f.run(f.pool)).toMatchObject({ observed: 1, started: 0 });
    expect(await f.run(f.pool)).toMatchObject({ observed: 1, started: 0 });
    expect(f.task.status).toBe('in_progress');
    expect(f.task.result.toonflow_post_merge_qa_failure).toMatchObject({ head, base, merge_sha: mergeSha,
      merge_tree: mergeTree, run_id: qaRunId, exit_code: 78 });
    expect(f.dispatchQa.mock.calls.map(([request]) => request.action)).toEqual(['inspect']);
    expect(f.pool.query.mock.calls.filter(([sql]) => sql.includes('UPDATE tasks'))).toHaveLength(1);
  });
});

describe('中央 Toonflow 候选 QA', () => {
  it('同 PR 原生 CI 与任务冻结身份确认后通过原 Worker 只首次启动', async () => {
    const f = setup();
    expect(await f.run(f.pool)).toEqual({ evaluated: 1, started: 1, observed: 0, merged: 0, unavailable: 0 });
    expect(await f.run(f.pool)).toEqual({ evaluated: 1, started: 0, observed: 1, merged: 0, unavailable: 0 });
    expect(f.dispatchQa.mock.calls.map(([request]) => request.action)).toEqual(['inspect', 'start', 'inspect']);
    expect(f.dispatchQa.mock.calls[1][0]).toMatchObject({ task: { id: taskId, payload: { current_run_id: runId } },
      candidate: { repo, pr, head, base, url } });
    expect(f.pool.query.mock.calls[0][1]).toEqual([repo, 'refs/heads/master', '["toonflow_managed_coding"]', null, 4]);
    expect(f.pool.query.mock.calls.some(([, values]) => values?.[3] === taskId)).toBe(true);
  });

  it('原 Worker 已收启动但回执丢失时，仅查同一 QA 运行', async () => {
    const f = setup();
    f.dispatchQa.mockImplementation(async ({ action }) => {
      if (action === 'inspect') return { status: f.control.worker, run_id: qaRunId };
      f.control.worker = 'running';
      throw new Error('native start receipt unavailable');
    });
    expect(await f.run(f.pool)).toMatchObject({ unavailable: 1, started: 0 });
    expect(await f.run(f.pool)).toMatchObject({ observed: 1, started: 0 });
    expect(f.dispatchQa.mock.calls.map(([request]) => request.action)).toEqual(['inspect', 'start', 'inspect']);
    for (const [request] of f.dispatchQa.mock.calls) {
      expect(request).toMatchObject({ task: { id: taskId, payload: { current_run_id: runId } },
        candidate: { repo, pr, head, base, url } });
      expect(request.candidate).not.toHaveProperty('retry');
    }
  });

  it('没有候选、隔离运行或无签名公钥时不接触 GitHub 或 Worker', async () => {
    const f = setup();
    f.control.listed = [];
    expect(await f.run(f.pool)).toMatchObject({ evaluated: 0, started: 0 });
    await createCentralToonflowQaJob({ ...f.options, env: { NODE_ENV: 'test' } })(f.pool);
    await createCentralToonflowQaJob({ ...f.options, publicKey: null })(f.pool);
    expect(f.pool.query).toHaveBeenCalledTimes(1);
    expect(f.readGitHub).not.toHaveBeenCalled();
    expect(f.dispatchQa).not.toHaveBeenCalled();
  });

  it.each([
    ['不同 PR', f => { f.native.pull_requests[0].number++; }],
    ['旧基线原生 CI', f => { f.native.pull_requests[0].base.sha = head; }],
    ['失败', f => { f.native.conclusion = 'failure'; }],
    ['错误 Actions App', f => { f.check.app.id = 999; }],
    ['CI run URL 错仓', f => { f.native.html_url = 'https://github.com/another/repo/actions/runs/123'; }],
    ['check URL 错仓', f => { f.check.details_url = 'https://github.com/another/repo/actions/runs/123/job/456'; }],
    ['工作流内容改变', f => { f.files.head.sha = 'b'.repeat(40); }],
    ['工作流 URL 错基线', f => { f.files.base.html_url = f.files.head.html_url; }],
    ['额外冲突的官方 PR', f => { f.native.pull_requests.push({ number: pr + 1 }); }],
    ['格式异常的官方 PR 列表', f => { f.native.pull_requests = null; }],
    ['Actions check 的官方 PR 冲突', f => { f.check.pull_requests = [{ number: pr + 1 }]; }],
    ['错 HEAD job', f => { f.job.head_sha = base; }],
    ['同 HEAD 资格非唯一', f => { f.control.current = [f.task, { ...f.task, id: otherId }]; }],
    ['错误路由', f => { f.verifyRoute.mockRejectedValue(new Error('stale route')); }],
    ['GitHub 不可确认', f => { f.readGitHub.mockRejectedValue(new Error('unavailable')); }],
    ['产品配置单', f => { f.task.task_type = 'dev'; }],
  ])('%s 不启动独立 QA', async (_label, change) => {
    const f = setup();
    change(f);
    expect(await f.run(f.pool)).toMatchObject({ started: 0 });
    expect(f.dispatchQa).not.toHaveBeenCalled();
  });

  it.each([{ label: '缺字段', links: undefined }, { label: '空数组', links: [] }])(
    '官方 workflow run PR 列表 $label 时用唯一同仓当前 PR 补证', async ({ links }) => {
    const f = setup();
    f.native.pull_requests = links;
    expect(await f.run(f.pool)).toMatchObject({ started: 1, unavailable: 0 });
    expect(f.readGitHub).toHaveBeenCalledWith(f.paths.pulls);
    expect(f.dispatchQa.mock.calls.map(([request]) => request.action)).toEqual(['inspect', 'start']);
  });

  it.each(['多 PR', '基线不符', '来源不符', 'PR 关闭'])('缺列表且 %s 时拒绝补证', async reason => {
    const f = setup();
    delete f.native.pull_requests;
    if (reason === '多 PR') f.listed.push({ ...f.pull, number: pr + 1 });
    if (reason === '基线不符') f.pull.base.sha = head;
    if (reason === '来源不符') f.pull.head.repo.full_name = 'other/repo';
    if (reason === 'PR 关闭') f.pull.state = 'closed';
    expect(await f.run(f.pool)).toMatchObject({ started: 0, unavailable: 0 });
    expect(f.readGitHub).toHaveBeenCalledWith(f.paths.pulls);
    expect(f.dispatchQa).not.toHaveBeenCalled();
  });

  it('Worker 查看后唯一补证 PR 改变时保留待验状态', async () => {
    const f = setup();
    delete f.native.pull_requests;
    f.dispatchQa.mockImplementation(async ({ action }) => {
      if (action === 'inspect') {
        f.pull.base.sha = head;
        return { status: 'not_found' };
      }
      throw new Error('dispatch was not eligible');
    });
    expect(await f.run(f.pool)).toMatchObject({ started: 0, unavailable: 0 });
    expect(f.dispatchQa.mock.calls.map(([request]) => request.action)).toEqual(['inspect']);
  });

  it('官方 PR 数组出现冲突时不尝试唯一 PR 补证', async () => {
    const f = setup();
    f.native.pull_requests[0].base.sha = head;
    expect(await f.run(f.pool)).toMatchObject({ started: 0 });
    expect(f.readGitHub).not.toHaveBeenCalledWith(f.paths.pulls);
    expect(f.dispatchQa).not.toHaveBeenCalled();
  });

  it.each(['run', 'base', 'app', 'ci', 'already-signed'])('Worker 查看后 %s 变化，不启动独立 QA', async drift => {
    const f = setup();
    f.dispatchQa.mockImplementation(async ({ action }) => {
      if (action !== 'inspect') throw new Error('dispatch was not eligible');
      if (drift === 'run') f.control.current[0].payload.current_run_id = otherId;
      if (drift === 'base') f.control.current[0].payload.base_sha = head;
      if (drift === 'app') f.verifyPull.mockResolvedValue(false);
      if (drift === 'ci') f.native.run_attempt++;
      if (drift === 'already-signed') signTask(f.control.current[0]);
      return { status: 'not_found' };
    });
    expect(await f.run(f.pool)).toMatchObject({ started: 0, unavailable: 0 });
    expect(f.dispatchQa.mock.calls.map(([request]) => request.action)).toEqual(['inspect']);
  });

  it.each(['running', 'unknown', 'exited', 'rejected'])('已有 Worker 回执 %s 时不启动新运行', async state => {
    const f = setup();
    f.control.worker = state;
    expect(await f.run(f.pool)).toMatchObject({ started: 0, observed: 1 });
    expect(f.dispatchQa.mock.calls.map(([request]) => request.action)).toEqual(['inspect']);
  });

  it.each([[78, 'CODING_MERGE_INDEPENDENT_CASE_MISSING'], [1, 'CODING_MERGE_INDEPENDENT_RUN_FAILED'],
    [null, 'CODING_MERGE_INDEPENDENT_RUN_INTERRUPTED']])(
    '独立验收退出 %s 后将精确候选的失败写回原任务', async (exitCode, code) => {
      const f = setup();
      f.dispatchQa.mockResolvedValue({ status: 'exited', exit_code: exitCode, run_id: qaRunId });
      await f.run(f.pool);
      const writes = f.pool.query.mock.calls.filter(([sql]) => sql.includes('UPDATE tasks'));
      expect(writes).toHaveLength(1);
      const [[sql, args]] = writes;
      expect(sql).toContain("status = 'in_progress'");
      expect(sql).toContain('payload IS NOT DISTINCT FROM');
      expect(sql).toContain("{coding_pathway_qa_failure,development_run_id}' IS DISTINCT FROM $8");
      expect(sql).toContain('result = $5::jsonb');
      expect(args).toEqual([taskId, { code, pr, head, base, run_id: qaRunId, exit_code: exitCode, retry: null,
        development_run_id: runId }, f.task.payload, f.task.claimed_by, f.task.result, head, base, runId, '0']);
      expect(f.dispatchQa.mock.calls.map(([request]) => request.action)).toEqual(['inspect']);
    },
  );

  it('已读出的原任务独立签名保留原运行', async () => {
    const f = setup();
    signTask(f.task);
    expect(await f.run(f.pool)).toMatchObject({ started: 0 });
    expect(f.readGitHub).not.toHaveBeenCalled();
    expect(f.dispatchQa).not.toHaveBeenCalled();
  });

  it('明确交付策略阻塞时，独立签名通过仍不进入 GitHub 写入', async () => {
    const f = setup();
    sealTask(f.task);
    const verifyShipping = vi.fn(async () => ({ mode: 'held', code: 'TOONFLOW_SHIPPING_REQUEST_UNCONFIRMED' }));
    const run = createCentralToonflowQaJob({ ...f.options, verifyShipping });
    expect(await run(f.pool)).toMatchObject({ merged: 0 });
    expect(verifyShipping).toHaveBeenCalledWith(expect.objectContaining({
      db: f.pool, task: f.task, expected: expect.objectContaining({ runId, branch,
        candidate: { repo, pr, head, base, url } }),
    }));
    expect(f.readGitHub.mock.calls.every(([, request]) => request?.method == null)).toBe(true);
    verifyShipping.mockResolvedValue({ mode: 'explicit' });
    expect(await run(f.pool)).toMatchObject({ merged: 1 });
  });

  it('同一原单签名通过后 GitHub 状态可读回才提交精确合并', async () => {
    const f = setup();
    sealTask(f.task);
    expect(await f.run(f.pool)).toMatchObject({ merged: 1 });
    const requests = f.readGitHub.mock.calls;
    const publish = requests.findIndex(([path]) => path === f.paths.publish);
    const merge = requests.findIndex(([path]) => path === f.paths.merge);
    expect(publish).toBeGreaterThan(0);
    expect(merge).toBeGreaterThan(publish);
    expect(requests.slice(publish + 1, merge).map(([path]) => path)).toContain(f.paths.statuses);
    expect(f.statuses).toEqual([expect.objectContaining({ context: f.context, state: 'success', target_url: runUrl,
      description: expect.stringMatching(/^P-Stack independent QA [a-f0-9]{64}$/), creator: f.actor })]);
  });

  it('同一原单签名通过后精确 squash；再次扫描已合并 PR 不重复写入', async () => {
    const f = setup();
    sealTask(f.task);
    expect(await f.run(f.pool)).toMatchObject({ merged: 1, started: 0 });
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, started: 0 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request?.method === 'PUT')).toEqual([
      [f.paths.merge, { method: 'PUT', body: { sha: head, merge_method: 'squash' } }],
    ]);
    expect(f.readGitHub).toHaveBeenCalledWith(f.paths.mergeCommit);
    expect(f.dispatchQa).not.toHaveBeenCalled();
  });

  it.each([
    ['不是现役写执行者', f => { f.actor.id++; }],
    ['同 id 的执行者登录名改变', f => { f.actor.login = 'unapproved-owner'; }],
    ['管理员可略过分支保护', f => { f.protection.enforce_admins.enabled = false; }],
    ['主干可强推', f => { f.protection.allow_force_pushes.enabled = true; }],
    ['取消 PR 审查要求', f => { delete f.protection.required_pull_request_reviews; }],
    ['非严格的基线检查', f => { f.protection.required_status_checks.strict = false; }],
    ['不要求解决讨论', f => { f.protection.required_conversation_resolution.enabled = false; }],
    ['保护中的 required check App 漂移', f => { f.protection.required_status_checks.checks[0].app_id++; }],
    ['当前 PR 草稿', f => { f.pull.draft = true; }],
    ['当前 PR 转向其他分支', f => { f.pull.base.ref = 'staging'; }],
    ['产品同名仓被替换', f => { f.pull.base.repo.id++; }],
    ['来源改为其他仓', f => { f.pull.head.repo.full_name = 'another/repo'; }],
    ['当前 PR HEAD 更新', f => { f.pull.head.sha = mergeSha; }],
    ['当前 PR 基线更新', f => { f.pull.base.sha = mergeSha; }],
    ['远端 master 更新', f => { f.master.object.sha = mergeSha; }],
    ['官方原生 check App 漂移', f => { f.check.app.id++; }],
    ['官方 run 绑定错误 PR', f => { f.native.pull_requests[0].number++; }],
    ['原任务终态已登记', f => { f.task.result.ship_terminal = { pr_state: 'MERGED' }; }],
    ['签名 seal 错原运行', f => { f.task.result.toonflow_coding_qa_verified.run_id = otherId; }],
    ['原单在锁定前换运行', f => { f.control.current = [structuredClone(f.task)]; f.control.current[0].payload.current_run_id = otherId; }],
    ['行锁遇到竞争', f => {
      const query = f.pool.query.getMockImplementation();
      f.pool.query.mockImplementation((sql, values) => {
        if (sql.includes('FOR UPDATE NOWAIT')) throw new Error('lock not available');
        return query(sql, values);
      });
    }],
  ])('%s 不写合并请求', async (_label, change) => {
    const f = setup();
    sealTask(f.task);
    change(f);
    expect(await f.run(f.pool)).toMatchObject({ merged: 0 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request?.method === 'PUT')).toEqual([]);
  });

  it('初验成功后官方 run 尝试更新，不使用旧成功结果提交合并', async () => {
    const f = setup();
    sealTask(f.task);
    const read = f.readGitHub.getMockImplementation();
    f.readGitHub.mockImplementation(async (path, request) => {
      const response = await read(path, request);
      if (path === f.paths.jobs) f.native.run_attempt++;
      return response;
    });
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, started: 0 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request?.method === 'PUT')).toEqual([]);
  });

  it('核验官方工作流后再次读取 PR，改指其他分支时不写', async () => {
    const f = setup();
    sealTask(f.task);
    const read = f.readGitHub.getMockImplementation();
    f.readGitHub.mockImplementation(async (path, request) => {
      if (path === f.paths.check) f.pull.base.ref = 'staging';
      return read(path, request);
    });
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, started: 0 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request?.method === 'PUT')).toEqual([]);
  });

  it('同一任务在锁后重读且路由在该事务中核实', async () => {
    const f = setup();
    sealTask(f.task);
    expect(await f.run(f.pool)).toMatchObject({ merged: 1 });
    expect(f.pool.query.mock.calls.map(([sql]) => sql)).toEqual([
      expect.stringContaining('ORDER BY CASE'), 'BEGIN', expect.stringContaining('FOR UPDATE NOWAIT'), 'COMMIT',
    ]);
    const routeDb = f.verifyRoute.mock.calls[0][0];
    expect(routeDb).not.toBe(f.pool);
    expect(routeDb.release).toHaveBeenCalledOnce();
  });

  it('请求回执丢失后从同仓 PR 读取既有合并，无重复提交', async () => {
    const f = setup();
    sealTask(f.task);
    f.native.pull_requests = [];
    const read = f.readGitHub.getMockImplementation();
    f.readGitHub.mockImplementation(async (path, request) => {
      const response = await read(path, request);
      if (request?.method === 'PUT') throw new Error('merge response lost after accepted');
      return response;
    });
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, unavailable: 1 });
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, observed: 1, unavailable: 0 });
    expect(f.readGitHub).toHaveBeenCalledWith(f.paths.mergeCommit);
    expect(f.readGitHub.mock.calls.filter(([, request]) => request?.method === 'PUT')).toHaveLength(1);
  });

  it('GitHub 合并回包成功但父提交不符时不确认，也不改写或再提交', async () => {
    const f = setup();
    sealTask(f.task);
    f.commit.parents[0].sha = mergeSha;
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, unavailable: 1 });
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, observed: 0 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request?.method === 'PUT')).toHaveLength(1);
  });

  it.each([403, 405, 409])('GitHub 返回 %i 保持原任务，不使用替代合并命令', async status => {
    const f = setup();
    sealTask(f.task);
    const read = f.readGitHub.getMockImplementation();
    f.readGitHub.mockImplementation((path, request) => {
      if (request?.method === 'PUT') throw new Error(`GitHub ${status}`);
      return read(path, request);
    });
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, unavailable: 1 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request?.method === 'PUT')).toEqual([
      [f.paths.merge, { method: 'PUT', body: { sha: head, merge_method: 'squash' } }],
    ]);
    expect(f.dispatchQa).not.toHaveBeenCalled();
  });

  it.each(['陌生执行者', '错原生运行地址', '错误状态大小写', '过期自有回执'])('%s 的已有状态不能授权精确合并', async scenario => {
    const f = setup();
    sealTask(f.task);
    const stale = scenario === '过期自有回执';
    f.statuses.push({ id: 1, context: scenario === '错误状态大小写' ? f.context.toUpperCase() : f.context,
      state: 'success', description: 'P-Stack independent QA ' + base + 'c'.repeat(24),
      creator: { ...f.actor, ...(scenario === '陌生执行者' ? { id: 9 } : {}) },
      target_url: scenario === '错原生运行地址' ? 'https://github.com/bad/repo/actions/runs/123' : runUrl });
    expect(await f.run(f.pool)).toMatchObject({ merged: stale ? 1 : 0 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request)).toHaveLength(stale ? 2 : 0);
    if (stale) expect(f.statuses[0].description).not.toBe(f.statuses[1].description);
  });

  it('状态 POST 回包丢失但真实已发布，下一轮只读同状态再合并', async () => {
    const f = setup();
    sealTask(f.task);
    const read = f.readGitHub.getMockImplementation();
    f.readGitHub.mockImplementation(async (path, request) => {
      const response = await read(path, request);
      if (path === f.paths.publish) throw new Error('status write accepted but response lost');
      return response;
    });
    expect(await f.run(f.pool)).toMatchObject({ merged: 0, unavailable: 1 });
    expect(await f.run(f.pool)).toMatchObject({ merged: 1 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request).map(([path]) => path)).toEqual([f.paths.publish, f.paths.merge]);
  });

  it.each(['status', 'head', 'master', 'native attempt'])('状态提交后 %s 漂移，不提交合并', async field => {
    const f = setup();
    sealTask(f.task);
    const read = f.readGitHub.getMockImplementation();
    let readsAfterPublish = 0;
    f.readGitHub.mockImplementation(async (path, request) => {
      if (field === 'status' && path === f.paths.statuses && f.statuses.length && ++readsAfterPublish === 2) f.statuses[0].creator.id++;
      const response = await read(path, request);
      if (path === f.paths.publish) {
        if (field === 'head') f.pull.head.sha = mergeSha;
        if (field === 'master') f.master.object.sha = mergeSha;
        if (field === 'native attempt') f.native.run_attempt++;
      }
      return response;
    });
    expect(await f.run(f.pool)).toMatchObject({ merged: 0 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request).map(([path]) => path)).toEqual([f.paths.publish]);
  });

  it('只观察此前已合并但无状态的原 PR，不事后补写', async () => {
    const f = setup();
    sealTask(f.task);
    Object.assign(f.pull, { state: 'closed', merged: true, merged_at: '2026-12-05T00:00:00Z', merge_commit_sha: mergeSha });
    expect(await f.run(f.pool)).toMatchObject({ observed: 1 });
    expect(f.readGitHub.mock.calls.filter(([, request]) => request)).toEqual([]);
  });

  it('GitHub 最新尝试在查验 job 时变化，不能用旧绿灯', async () => {
    const f = github();
    f.readGitHub.mockResolvedValueOnce({ workflow_runs: [structuredClone(f.native)] });
    f.native.run_attempt++;
    expect(await verifyToonflowNativeRegression({ pr, head, base }, branch, f.readGitHub)).toBe(false);
  });
});
