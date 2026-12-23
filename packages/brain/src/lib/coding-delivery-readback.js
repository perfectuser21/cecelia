import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { independentBase } from './coding-pathway-completion.js';
import managed from '../../scripts/fleet-worker/managed-coding-repositories.cjs';

const run = promisify(execFile);
async function readGitHub(args) {
  const { stdout } = await run('gh', args, { timeout: 15000, maxBuffer: 1024 * 1024 });
  return JSON.parse(stdout);
}

export async function verifyCodingDelivery(task, pr, read = readGitHub) {
  const repo = task.payload?.base_repo ?? task.result?.ship_candidate?.repo;
  if (!managed.FULL_REPO.test(repo ?? '')) return false;
  const branch = managed.codingBaseBranch(repo)
    ?? await read(['api', `repos/${repo}`, '--jq', '.default_branch | @json']);
  if (!managed.validBaseBranch(branch) || (task.payload?.base_ref && task.payload.base_ref !== `refs/heads/${branch}`)) return false;
  const head = task.result?.ship_candidate?.head_sha ?? task.result?.coding_pathway_verification?.head_sha;
  const merge = pr.mergeCommit?.oid;
  if (pr.state !== 'MERGED' || pr.baseRefName !== branch || !task.payload?.branch || pr.headRefName !== task.payload.branch
    || pr.isCrossRepository !== false || !/^[a-f0-9]{40}$/.test(merge ?? '') || pr.headRefOid !== head
    || !pr.url.startsWith(`https://github.com/${repo}/pull/`)) return false;
  const [checks, comparison, commit] = await Promise.all([
    read(['pr', 'checks', pr.url, '--required', '--json', 'name,bucket']),
    read(['api', `repos/${repo}/compare/${merge}...${encodeURIComponent(branch)}`, '--jq',
      '{status,ancestor:.merge_base_commit.sha}']),
    read(['api', `repos/${repo}/commits/${merge}`, '--jq', '{base:.parents[0].sha}']),
  ]);
  return /^[a-f0-9]{40}$/.test(commit.base ?? '') && commit.base === independentBase(task)
    && Array.isArray(checks) && checks.some(check => check.bucket === 'pass')
    && checks.every(check => check.bucket === 'pass' || check.bucket === 'skipping')
    && ['identical', 'ahead'].includes(comparison.status) && comparison.ancestor === merge;
}
