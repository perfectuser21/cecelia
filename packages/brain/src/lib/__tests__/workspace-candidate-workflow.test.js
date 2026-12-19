import { describe, expect, it } from 'vitest';
import { verifyWorkspaceWorkflow } from '../workspace-candidate-workflow.js';

const repo = 'perfectuser21/zenithjoy-workspace';
const merge = 'b140487359007c6b2c10c802a37c471c7a55c26a';
const base = 'e20e05a61e90ef22ed808693035a7f301228547e';
const head = 'fa0f29039e241bfb661bcc4bd177763e6db121c1';
const time = value => '2026-12-19T' + value + 'Z';
const url = 'https://github.com/' + repo + '/pull/2761';
const branch = 'cp-12120640-remove-leadgen-execution';
const repository = { full_name: repo };

function scenario() {
  const pr = {
    url, state: 'MERGED', mergedAt: time('08:22:27'), headRefOid: head, baseRefName: 'main',
    headRefName: branch, isCrossRepository: false, mergeCommit: { oid: merge }, sealedBase: base,
  };
  const observations = {
    pilot: 50464836382, run: 50467926438, attempt: 1,
    hosts: [{ target: 'mmv', observed_at: time('08:58:56.513') }, { target: 'xian-m4', observed_at: time('09:08:53.703') }],
  };
  const pull = {
    number: 2761, html_url: url, state: 'closed', merged: true, merged_at: pr.mergedAt, merge_commit_sha: merge,
    base: { ref: 'main', sha: base, repo: repository }, head: { ref: branch, sha: head, repo: repository },
  };
  const commit = { sha: merge, parents: [{ sha: base }] };
  const success = { status: 'completed', conclusion: 'success' };
  const common = { ...success, head_branch: 'main', head_sha: merge, repository, head_repository: repository };
  const pilot = {
    ...common, id: observations.pilot, workflow_id: 373416709, path: '.github/workflows/pilot-release-verification.yml',
    event: 'push', run_attempt: 2, created_at: time('08:22:29'), run_started_at: time('08:26:59'), updated_at: time('08:57:03'),
  };
  const run = {
    ...common, id: observations.run, workflow_id: 370019808, path: '.github/workflows/deploy-phone-adb-controller.yml',
    event: 'workflow_run', run_attempt: 1, created_at: time('08:57:05'), run_started_at: time('08:57:05'), updated_at: time('09:09:08'),
  };
  const job = {
    ...success, run_id: run.id, run_attempt: 1, head_branch: 'main', head_sha: merge,
    name: '候选准备或同版本真实验收后晋级', started_at: time('08:57:13'), completed_at: time('09:09:07'),
    steps: [
      { ...success, name: '核验固定来源（新部署核Pilot，恢复核原事务来源）', started_at: time('08:57:22'), completed_at: time('08:57:26') },
      { ...success, name: 'SSH 到 mmv 部署两机 + drift-check + Bark 通知', started_at: time('08:57:34'), completed_at: time('09:09:05') },
    ],
  };
  const replies = new Map([
    ['pulls/2761', pull], ['commits/' + merge, commit], ['actions/runs/50464836382', pilot],
    ['actions/runs/50467926438', run], ['actions/runs/50467926438/attempts/1/jobs', { total_count: 1, jobs: [job] }],
  ]);
  const read = async path => replies.get(path.replace('repos/' + repo + '/', ''));
  return { pr, observations, pull, commit, pilot, job, run, verify: () => verifyWorkspaceWorkflow(pr, observations, read) };
}

describe('Workspace 候选安装来源', () => {
  it('核对压缩合并、同提交 Pilot 自动运行及两机部署时间', async () => {
    await expect(scenario().verify()).resolves.toEqual({ run_id: 50467926438, attempt: 1, pilot_run_id: 50464836382 });
  });
  it.each([
    ['外仓', s => { s.pr.url = url.replace('perfectuser21', 'other'); }],
    ['PR 头变更', s => { s.pull.head.sha = base; }],
    ['合并时间错配', s => { s.pull.merged_at = time('08:22:26'); }],
    ['非封存父提交', s => { s.commit.parents[0].sha = head; }],
    ['另一个二父提交', s => { s.commit.parents.push({ sha: base }); }],
    ['手动 Pilot', s => { s.pilot.event = 'workflow_dispatch'; }],
    ['Pilot 失败', s => { s.pilot.conclusion = 'failure'; }],
    ['Pilot 晚于候选', s => { s.pilot.updated_at = time('08:58:00'); }],
    ['其他工作流', s => { s.run.workflow_id++; }],
    ['路径变化', s => { s.run.path += '.bak'; }],
    ['仓库变化', s => { s.run.repository = { full_name: 'other/repo' }; }],
    ['部署分支错误', s => { s.run.head_branch = 'other'; }],
    ['其他提交', s => { s.run.head_sha = head; }],
    ['其他尝试', s => { s.run.run_attempt++; }],
    ['手动恢复', s => { s.run.event = 'workflow_dispatch'; }],
    ['任务跳过', s => { s.job.conclusion = 'skipped'; }],
    ['前置步骤缺失', s => { s.job.steps.shift(); }],
    ['部署步骤跳过', s => { s.job.steps[1].conclusion = 'skipped'; }],
    ['观测早于部署', s => { s.observations.hosts[0].observed_at = time('08:57:33'); }],
    ['观测晚于部署', s => { s.observations.hosts[1].observed_at = time('09:09:06'); }],
    ['重复主机', s => { s.observations.hosts[0].target = 'xian-m4'; }],
    ['非法运行号', s => { s.observations.run = '../other'; }],
  ])('拒绝%s', async (_, change) => {
    const s = scenario();
    change(s);
    await expect(s.verify()).rejects.toThrow();
  });
});

it('GitHub 未授权时不得将已保存的候选元数据当成交付依据', async()=>{
  const {pr,observations}=scenario();
  const denied=async()=>{throw Error('HTTP 401');};
  await expect(verifyWorkspaceWorkflow(pr,observations,denied)).rejects.toThrow('HTTP 401');
});
