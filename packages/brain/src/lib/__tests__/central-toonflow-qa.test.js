import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { codingStageReceipt } from '../../routes/__tests__/helpers/coding-pathway-receipt.js';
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
  const control = { listed: [task], current: [task], worker: 'not_found' };
  const pool = { query: vi.fn(async sql => ({
    rows: structuredClone(sql.includes('ORDER BY CASE') ? control.listed : control.current),
  })) };
  pool.connect = vi.fn(async () => ({ query: pool.query, release: vi.fn() }));
  const verifyRoute = vi.fn(async () => {});
  const verifyPull = vi.fn(async () => true);
  const dispatchQa = vi.fn(async ({ action }) => {
    if (action === 'inspect') return { status: control.worker };
    control.worker = 'running';
    return { status: 'accepted', run_id: qaRunId };
  });
  const options = { verifyRoute, verifyPull, dispatchQa, publicKey, readGitHub: source.readGitHub, env: { NODE_ENV: 'production' } };
  return { ...source, task, control, pool, verifyRoute, verifyPull, dispatchQa, options,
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

describe('中央 Toonflow 候选 QA', () => {
  it('同 PR 原生 CI 与任务冻结身份确认后通过原 Worker 只首次启动', async () => {
    const f = setup();
    expect(await f.run(f.pool)).toEqual({ evaluated: 1, started: 1, observed: 0, unavailable: 0 });
    expect(await f.run(f.pool)).toEqual({ evaluated: 1, started: 0, observed: 1, unavailable: 0 });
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

  it('已读出的原任务独立签名保留原运行', async () => {
    const f = setup();
    signTask(f.task);
    expect(await f.run(f.pool)).toMatchObject({ started: 0 });
    expect(f.readGitHub).not.toHaveBeenCalled();
    expect(f.dispatchQa).not.toHaveBeenCalled();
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

  it('GitHub 最新尝试在查验 job 时变化，不能用旧绿灯', async () => {
    const f = github();
    f.readGitHub.mockResolvedValueOnce({ workflow_runs: [structuredClone(f.native)] });
    f.native.run_attempt++;
    expect(await verifyToonflowNativeRegression({ pr, head, base }, branch, f.readGitHub)).toBe(false);
  });
});
