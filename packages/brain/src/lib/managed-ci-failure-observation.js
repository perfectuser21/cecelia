import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const SHA = /^[a-f0-9]{40}$/;
const BRANCH = /^cp-[A-Za-z0-9_-]{1,120}$/;
const MATRIX_CHECK = /^Check \((?:brain-unit [1-6]|brain-integration |image |ops |scripts )\)$/;
const validId = value => Number.isSafeInteger(value) && value > 0;
const workspaceCodeSteps = new Map([
  ['Dashboard Lint, Typecheck and Build', ['Lint Dashboard', 'Typecheck Dashboard']],
  ['API Lint and Typecheck', ['Typecheck API']],
]);
const trustedCi = new Map([
  ['perfectuser21/cecelia', {
    id: 255407455,
    path: '.github/workflows/ci.yml',
    matchesCodeStep: (job, step) => MATRIX_CHECK.test(job) && step === 'Run actual checks',
  }],
  ['perfectuser21/zenithjoy-workspace', {
    id: 248866843,
    path: '.github/workflows/ci-l3-code.yml',
    requireUnchangedWorkflow: true,
    matchesCodeStep: (job, step) => workspaceCodeSteps.get(job)?.includes(step) === true,
  }],
]);

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

async function githubApi(path) {
  const { stdout } = await exec('gh', ['api', '--hostname', 'github.com', '--method', 'GET', path], {
    timeout: 10_000, maxBuffer: 2 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

function pullBranch(pull, { repo, pr, head }) {
  const branch = pull?.head?.ref;
  if (pull?.number !== pr || pull.state !== 'open' || pull.draft !== false || pull.merged !== false
    || pull.html_url !== `https://github.com/${repo}/pull/${pr}` || pull.base?.ref !== 'main'
    || pull.base.repo?.full_name !== repo || pull.head?.repo?.full_name !== repo
    || pull.head.sha !== head || typeof branch !== 'string' || !BRANCH.test(branch)) {
    fail('MANAGED_CI_FAILURE_UNVERIFIED');
  }
  return branch;
}

function checkRun(record, { repo, head, run, attempt, branch, runUrl, workflow }) {
  if (record?.id !== run || record.run_attempt !== attempt || record.workflow_id !== workflow.id
    || record.path !== workflow.path || record.event !== 'pull_request' || record.status !== 'completed'
    || record.conclusion !== 'failure' || record.repository?.full_name !== repo
    || record.head_repository?.full_name !== repo || record.head_sha !== head || record.head_branch !== branch
    || record.html_url !== runUrl) {
    fail('MANAGED_CI_FAILURE_UNVERIFIED');
  }
}

function collectFailures(report, { run, attempt, head, runUrl, workflow }) {
  if (!Array.isArray(report?.jobs) || report.total_count !== report.jobs.length
    || report.jobs.length === 0 || report.jobs.length > 100) fail('MANAGED_CI_FAILURE_UNVERIFIED');
  const seen = new Set();
  const failures = [];
  for (const job of report.jobs) {
    if (!validId(job?.id) || seen.has(job.id) || job.run_id !== run || job.run_attempt !== attempt
      || job.head_sha !== head || job.status !== 'completed' || job.html_url !== `${runUrl}/job/${job.id}`) {
      fail('MANAGED_CI_FAILURE_UNVERIFIED');
    }
    seen.add(job.id);
    if (job.conclusion === 'failure' && typeof job.name === 'string'
      && Array.isArray(job.steps) && job.steps.some(step => step?.status === 'completed'
        && step.conclusion === 'failure' && workflow.matchesCodeStep(job.name, step.name))) {
      failures.push({ id: job.id, name: job.name, url: job.html_url });
    }
  }
  if (failures.length === 0) fail('MANAGED_CI_FAILURE_UNVERIFIED');
  return failures;
}

async function requireUnchangedWorkflow(read, { repo, head, workflow }, base) {
  if (typeof base !== 'string' || !SHA.test(base)) fail('MANAGED_CI_FAILURE_UNVERIFIED');
  const contents = `repos/${repo}/contents/${workflow.path}?ref=`;
  const [baseline, candidate] = await Promise.all([read(contents + base), read(contents + head)]);
  if ([baseline, candidate].some(file => file?.type !== 'file' || file.path !== workflow.path
    || typeof file.sha !== 'string' || !SHA.test(file.sha)) || baseline.sha !== candidate.sha) {
    fail('MANAGED_CI_FAILURE_UNVERIFIED');
  }
}

export async function readManagedCiFailure(input, { readGithub = githubApi } = {}) {
  const { repo, pr, head, run, attempt } = input ?? {};
  const workflow = trustedCi.get(repo);
  if (!workflow || typeof head !== 'string' || !SHA.test(head)
    || ![pr, run, attempt].every(validId) || typeof readGithub !== 'function') {
    fail('MANAGED_CI_FAILURE_INVALID');
  }

  const prPath = `repos/${repo}/pulls/${pr}`;
  const runPath = `repos/${repo}/actions/runs/${run}`;
  const attemptPath = `${runPath}/attempts/${attempt}`;
  const runUrl = `https://github.com/${repo}/actions/runs/${run}`;
  const read = async path => {
    try {
      return await readGithub(path);
    } catch {
      fail('MANAGED_CI_FAILURE_GITHUB_UNAVAILABLE');
    }
  };

  const [pull, latestRun] = await Promise.all([read(prPath), read(runPath)]);
  const branch = pullBranch(pull, { repo, pr, head });
  const scope = { repo, head, run, attempt, branch, runUrl, workflow };
  checkRun(latestRun, scope);
  const [attemptRecord, report] = await Promise.all([read(attemptPath), read(`${attemptPath}/jobs?per_page=100`)]);
  checkRun(attemptRecord, scope);
  const failedJobs = collectFailures(report, scope);
  if (workflow.requireUnchangedWorkflow) await requireUnchangedWorkflow(read, scope, pull.base.sha);

  // Both the candidate and the latest attempt can change while reading the jobs.
  const [currentPull, currentRun] = await Promise.all([read(prPath), read(runPath)]);
  if (pullBranch(currentPull, { repo, pr, head }) !== branch) fail('MANAGED_CI_FAILURE_UNVERIFIED');
  if (workflow.requireUnchangedWorkflow && currentPull.base.sha !== pull.base.sha) {
    fail('MANAGED_CI_FAILURE_UNVERIFIED');
  }
  checkRun(currentRun, scope);
  return { repo, pr, head, branch, run, attempt, run_url: runUrl, failed_jobs: failedJobs };
}
