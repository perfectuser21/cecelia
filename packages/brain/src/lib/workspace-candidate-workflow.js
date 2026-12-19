import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const repo = 'perfectuser21/zenithjoy-workspace';
const prefix = 'https://github.com/' + repo + '/pull/';
const sha = /^[0-9a-f]{40}$/;
const exec = promisify(execFile);

async function readApi(path) {
  const { stdout } = await exec('gh', ['api', '--hostname', 'github.com', '--method', 'GET', path], { timeout: 15000 });
  return JSON.parse(stdout);
}

function check(condition, reason) {
  if (!condition) throw new Error('Workspace 候选来源核验失败：' + reason);
}

function timestamp(value) {
  const ms = Date.parse(value);
  check(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
    && Number.isFinite(ms), '时间戳无效');
  return ms;
}

const positive = n => Number.isSafeInteger(n) && n > 0;
const passed = value => value.status === 'completed' && value.conclusion === 'success';

function verifyRun(run, id, workflow, path, event, merge) {
  check(run.id === id && run.workflow_id === workflow && run.path === '.github/workflows/' + path
    && run.event === event && run.head_branch === 'main' && run.head_sha === merge
    && run.repository?.full_name === repo && run.head_repository?.full_name === repo
    && positive(run.run_attempt) && passed(run), '自动运行身份或结果不符');
  const created = timestamp(run.created_at);
  const start = timestamp(run.run_started_at);
  const end = timestamp(run.updated_at);
  check(created <= start && start <= end, '运行时间顺序无效');
  return { created, start, end };
}

function required(items, name) {
  const matches = items.filter(item => item.name === name);
  check(matches.length === 1 && passed(matches[0]), name);
  return matches[0];
}

function verifyDeployment(result, run, window, hosts) {
  check(result.total_count === result.jobs.length, '任务列表不完整');
  const job = required(result.jobs, '候选准备或同版本真实验收后晋级');
  check(job.run_id === run.id && job.run_attempt === run.run_attempt && job.head_branch === 'main'
    && job.head_sha === run.head_sha, '部署任务与运行不匹配');
  const source = required(job.steps, '核验固定来源（新部署核Pilot，恢复核原事务来源）');
  const deploy = required(job.steps, 'SSH 到 mmv 部署两机 + drift-check + Bark 通知');
  const start = timestamp(deploy.started_at);
  const end = timestamp(deploy.completed_at);
  const times = [window.start, timestamp(job.started_at), timestamp(source.started_at), timestamp(source.completed_at),
    start, end, timestamp(job.completed_at), window.end];
  check(times.every((v, i) => i === 0 || times[i - 1] <= v), '部署步骤顺序不符');
  check(hosts.length === 2 && ['mmv', 'xian-m4'].every(target => hosts.some(host => host.target === target)), '两机证据不完整');
  for (const host of hosts) {
    const observed = timestamp(host.observed_at);
    check(start <= observed && observed <= end, '观测超出部署步骤时间');
  }
}

export async function verifyWorkspaceWorkflow(pr, observations, readGithub = readApi) {
  const { pilot, run, attempt, hosts } = observations;
  const merge = pr.mergeCommit?.oid;
  const number = Number(pr.url?.slice(prefix.length));
  check(positive(number) && pr.url === prefix + number && pr.state === 'MERGED'
    && pr.baseRefName === 'main' && pr.isCrossRepository === false && pr.headRefName
    && [merge, pr.sealedBase, pr.headRefOid].every(value => typeof value === 'string' && sha.test(value)), 'PR 或封存版本不符');
  check([pilot, run, attempt].every(positive) && pilot !== run, '运行编号或尝试无效');
  const read = path => readGithub('repos/' + repo + '/' + path);
  const [pull, commit, pilotRun, candidate, jobs] = await Promise.all([
    read('pulls/' + number), read('commits/' + merge), read('actions/runs/' + pilot), read('actions/runs/' + run),
    read('actions/runs/' + run + '/attempts/' + attempt + '/jobs'),
  ]);
  // squash 合并没有第二父提交，因此必须从已合并的 PR 本身绑定原头。
  const merged = timestamp(pr.mergedAt);
  check(pull.number === number && pull.html_url === pr.url && pull.state === 'closed' && pull.merged === true
    && timestamp(pull.merged_at) === merged && pull.merge_commit_sha === merge
    && pull.base.repo.full_name === repo && pull.base.ref === 'main' && pull.base.sha === pr.sealedBase
    && pull.head.repo.full_name === repo && pull.head.ref === pr.headRefName && pull.head.sha === pr.headRefOid, 'PR 合并事实不符');
  check(commit.sha === merge && commit.parents[0]?.sha === pr.sealedBase
    && (commit.parents.length === 1 || (commit.parents.length === 2 && commit.parents[1].sha === pr.headRefOid)), '合并父提交不符');
  const before = verifyRun(pilotRun, pilot, 373416709, 'pilot-release-verification.yml', 'push', merge);
  const after = verifyRun(candidate, run, 370019808, 'deploy-phone-adb-controller.yml', 'workflow_run', merge);
  check(candidate.run_attempt === attempt && merged <= before.created && before.end <= after.created, '尝试号或触发时间不符');
  verifyDeployment(jobs, candidate, after, hosts);
  return { run_id: run, attempt, pilot_run_id: pilot };
}
