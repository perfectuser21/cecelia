import { describe, expect, it, vi } from 'vitest';
import { readManagedCiFailure } from '../managed-ci-failure-observation.js';

const repo = 'perfectuser21/cecelia';
const head = 'cbbe9341645bec63b5213fd46d035b52c79f98cc';
const branch = 'cp-12031120-poteto-ci-flake-retry';
const run = 47030816258;
const attempt = 1;
const pr = 7117;
const sourceJob = 143994931962;
const input = { repo, head, run, attempt, pr };
const runUrl = `https://github.com/${repo}/actions/runs/${run}`;
const runPath = `repos/${repo}/actions/runs/${run}`;
const prPath = `repos/${repo}/pulls/${pr}`;
const attemptPath = `${runPath}/attempts/${attempt}`;
const jobsPath = `${attemptPath}/jobs?per_page=100`;

function job(id, name, step, overrides = {}) {
  return {
    id, name, head_sha: head, html_url: `${runUrl}/job/${id}`, run_id: run, run_attempt: attempt,
    status: 'completed', conclusion: 'failure',
    steps: [{ number: 8, name: step, status: 'completed', conclusion: 'failure' }],
    ...overrides,
  };
}

function fixture() {
  const pull = {
    number: pr, state: 'open', draft: false, merged: false, html_url: `https://github.com/${repo}/pull/${pr}`,
    head: { sha: head, ref: branch, repo: { full_name: repo } },
    base: { ref: 'main', repo: { full_name: repo } },
  };
  const observation = {
    id: run, workflow_id: 255407455, path: '.github/workflows/ci.yml', event: 'pull_request',
    status: 'completed', conclusion: 'failure', head_sha: head, head_branch: branch, run_attempt: attempt,
    repository: { full_name: repo }, head_repository: { full_name: repo }, html_url: runUrl, pull_requests: [],
  };
  const exactAttempt = structuredClone(observation);
  const jobs = { total_count: 2, jobs: [
    job(sourceJob, 'Check (brain-unit 4)', 'Run actual checks'),
    job(143997381751, '源码保底通过', 'Require every selected check to finish successfully'),
  ] };
  const payloads = { [prPath]: pull, [runPath]: observation, [attemptPath]: exactAttempt, [jobsPath]: jobs };
  const readGithub = vi.fn(async path => {
    if (!Object.hasOwn(payloads, path)) throw new Error('unexpected GitHub request');
    return structuredClone(payloads[path]);
  });
  return { pull, observation, exactAttempt, jobs, readGithub };
}

describe('独立确认受管代码检查失败', () => {
  it('从原生 GitHub 读回失败 attempt 与实际矩阵失败，忽略聚合结果', async () => {
    const { readGithub } = fixture();
    await expect(readManagedCiFailure(input, { readGithub })).resolves.toEqual({
      ...input, branch, run_url: runUrl,
      failed_jobs: [{ id: sourceJob, name: 'Check (brain-unit 4)', url: `${runUrl}/job/${sourceJob}` }],
    });
    expect(readGithub.mock.calls.map(([path]) => path)).toEqual([
      prPath, runPath, attemptPath, jobsPath, prPath, runPath,
    ]);
  });

  it.each([
    { repo: 'untrusted/cecelia' }, { head: 'f'.repeat(39) }, { pr: '7117' },
    { run: Number.MAX_SAFE_INTEGER + 1 }, { run: 0 }, { attempt: 1.5 },
  ])('在发送请求前拒绝无效身份 %o', async overrides => {
    const { readGithub } = fixture();
    await expect(readManagedCiFailure({ ...input, ...overrides }, { readGithub }))
      .rejects.toMatchObject({ code: 'MANAGED_CI_FAILURE_INVALID' });
    expect(readGithub).not.toHaveBeenCalled();
  });

  it.each([
    ['头提交已更换', f => { f.pull.head.sha = 'f'.repeat(40); }],
    ['来自 fork', f => { f.pull.head.repo.full_name = 'untrusted/cecelia'; }],
    ['目标分支不符', f => { f.pull.base.ref = 'release'; }],
    ['草稿', f => { f.pull.draft = true; }],
    ['已关闭', f => { f.pull.state = 'closed'; }],
    ['非受管分支', f => { f.pull.head.ref = 'some-branch'; }],
    ['CI 名称相同但文件不同', f => { f.observation.path = '.github/workflows/another.yml'; }],
    ['CI 文件相同但不是固定 workflow', f => { f.observation.workflow_id += 1; }],
    ['事件类型不同', f => { f.observation.event = 'workflow_dispatch'; }],
    ['CI 分支不同', f => { f.observation.head_branch = 'cp-other'; }],
    ['CI 来自 fork', f => { f.exactAttempt.head_repository.full_name = 'untrusted/cecelia'; }],
    ['CI attempt 已经重跑', f => { f.observation.run_attempt = 2; }],
    ['指定 attempt 已取消', f => { f.exactAttempt.conclusion = 'cancelled'; }],
    ['指定 attempt 未结束', f => { f.exactAttempt.status = 'in_progress'; }],
    ['仅安装依赖失败', f => { f.jobs.jobs[0].steps[0].name = 'Install locked dependencies'; }],
    ['矩阵代码步骤取消', f => { f.jobs.jobs[0].steps[0].conclusion = 'cancelled'; }],
    ['job 因超时结束', f => { f.jobs.jobs[0].conclusion = 'timed_out'; }],
    ['失败步骤不在已知矩阵', f => { f.jobs.jobs[0].name = 'unrelated'; }],
    ['尝试记录对应另一运行', f => { f.jobs.jobs[0].run_id += 1; }],
    ['尝试记录来自另一 attempt', f => { f.jobs.jobs[0].run_attempt += 1; }],
    ['job HEAD 已换', f => { f.jobs.jobs[0].head_sha = 'f'.repeat(40); }],
    ['job 非原生链接', f => { f.jobs.jobs[0].html_url = 'https://untrusted.example/job'; }],
    ['job 列表不完整', f => { f.jobs.total_count += 1; }],
  ])('拒绝不足以授权的观察 %s', async (_name, change) => {
    const f = fixture();
    change(f);
    await expect(readManagedCiFailure(input, { readGithub: f.readGithub }))
      .rejects.toMatchObject({ code: 'MANAGED_CI_FAILURE_UNVERIFIED' });
  });

  it('在 jobs 读回期间新一轮 CI 排队时拒绝旧失败', async () => {
    const f = fixture();
    const readGithub = async path => {
      const result = await f.readGithub(path);
      if (path === jobsPath) f.observation.run_attempt = 2;
      return result;
    };
    await expect(readManagedCiFailure(input, { readGithub }))
      .rejects.toMatchObject({ code: 'MANAGED_CI_FAILURE_UNVERIFIED' });
  });

  it('在 jobs 读回期间 PR 提交漂移时拒绝旧失败', async () => {
    const f = fixture();
    const readGithub = async path => {
      const result = await f.readGithub(path);
      if (path === jobsPath) f.pull.head.sha = 'f'.repeat(40);
      return result;
    };
    await expect(readManagedCiFailure(input, { readGithub }))
      .rejects.toMatchObject({ code: 'MANAGED_CI_FAILURE_UNVERIFIED' });
  });

  it('GitHub 读取失败时不授权', async () => {
    const { readGithub } = fixture();
    readGithub.mockRejectedValueOnce(new Error('fixture outage'));
    await expect(readManagedCiFailure(input, { readGithub }))
      .rejects.toMatchObject({ code: 'MANAGED_CI_FAILURE_GITHUB_UNAVAILABLE' });
  });
});

function workspaceFixture(jobName, stepName) {
  const f = fixture();
  const workspaceRepo = 'perfectuser21/zenithjoy-workspace';
  const workspaceUrl = runUrl.replace(repo, workspaceRepo);
  const workspaceInput = { ...input, repo: workspaceRepo };
  for (const record of [f.observation, f.exactAttempt]) {
    record.repository.full_name = workspaceRepo;
    record.head_repository.full_name = workspaceRepo;
    record.workflow_id = 248866843;
    record.path = '.github/workflows/ci-l3-code.yml';
    record.html_url = workspaceUrl;
  }
  f.pull.base.repo.full_name = workspaceRepo;
  f.pull.base.sha = 'b'.repeat(40);
  f.pull.head.repo.full_name = workspaceRepo;
  f.pull.html_url = f.pull.html_url.replace(repo, workspaceRepo);
  f.jobs.jobs[0].name = jobName;
  f.jobs.jobs[0].steps[0].name = stepName;
  for (const entry of f.jobs.jobs) entry.html_url = entry.html_url.replace(repo, workspaceRepo);
  const workflowPath = f.observation.path;
  const workflowBlob = { path: workflowPath, type: 'file', sha: 'a'.repeat(40) };
  const baseRef = f.pull.base.sha;
  const baseWorkflow = structuredClone(workflowBlob);
  return {
    ...f,
    input: workspaceInput,
    url: workspaceUrl,
    workflowBlob,
    readGithub: path => {
      const workflowRequest = `repos/${workspaceRepo}/contents/${workflowPath}?ref=`;
      if (path === workflowRequest + baseRef) return structuredClone(baseWorkflow);
      if (path === workflowRequest + head) return structuredClone(workflowBlob);
      return f.readGithub(path.replace(workspaceRepo, repo));
    },
  };
}

describe('Workspace 现役 L3 代码检查', () => {
  it.each([
    ['Dashboard Lint, Typecheck and Build', 'Lint Dashboard'],
    ['Dashboard Lint, Typecheck and Build', 'Typecheck Dashboard'],
    ['API Lint and Typecheck', 'Typecheck API'],
  ])('接收匹配当前候选的 %s / %s', async (jobName, stepName) => {
    const f = workspaceFixture(jobName, stepName);
    await expect(readManagedCiFailure(f.input, { readGithub: f.readGithub })).resolves.toEqual({
      ...f.input, branch, run_url: f.url,
      failed_jobs: [{ id: sourceJob, name: jobName, url: `${f.url}/job/${sourceJob}` }],
    });
  });

  it.each([
    ['Security Audit', '根目录依赖漏洞门禁（含 dev）'],
    ['L3 Code Gate Passed', 'L3 Code Gate'],
    ['API Lint and Typecheck', 'Install dependencies'],
    ['API Lint and Typecheck', 'Typecheck Dashboard'],
    ['Check (brain-unit 4)', 'Run actual checks'],
  ])('拒绝 Workspace 非代码失败或不匹配的 %s / %s', async (jobName, stepName) => {
    const f = workspaceFixture(jobName, stepName);
    await expect(readManagedCiFailure(f.input, { readGithub: f.readGithub })).rejects
      .toMatchObject({ code: 'MANAGED_CI_FAILURE_UNVERIFIED' });
  });

  it.each([
    ['工作流 ID', f => { f.observation.workflow_id = 255407455; }],
    ['工作流路径', f => { f.exactAttempt.path = '.github/workflows/ci.yml'; }],
    ['候选 SHA', f => { f.pull.head.sha = 'f'.repeat(40); }],
    ['目标仓库', f => { f.pull.base.repo.full_name = repo; }],
    ['基线 SHA', f => { delete f.pull.base.sha; }],
    ['候选修改了受信工作流', f => { f.workflowBlob.sha = 'c'.repeat(40); }],
    ['候选工作流返回了其他文件', f => { f.workflowBlob.path = '.github/workflows/unrelated.yml'; }],
  ])('Workspace 仍校验%s', async (_dimension, change) => {
    const f = workspaceFixture('API Lint and Typecheck', 'Typecheck API');
    change(f);
    await expect(readManagedCiFailure(f.input, { readGithub: f.readGithub })).rejects
      .toMatchObject({ code: 'MANAGED_CI_FAILURE_UNVERIFIED' });
  });

  it('读回失败步骤时基线改变，拒绝旧观察', async () => {
    const f = workspaceFixture('API Lint and Typecheck', 'Typecheck API');
    const readGithub = async path => {
      const result = await f.readGithub(path);
      if (path.endsWith('/jobs?per_page=100')) f.pull.base.sha = 'd'.repeat(40);
      return result;
    };
    await expect(readManagedCiFailure(f.input, { readGithub })).rejects
      .toMatchObject({ code: 'MANAGED_CI_FAILURE_UNVERIFIED' });
  });
});
