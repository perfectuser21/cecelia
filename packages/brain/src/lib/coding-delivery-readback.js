import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { independentBase, readNativeDelivery } from './coding-pathway-completion.js';
import managed from '../../scripts/fleet-worker/managed-coding-repositories.cjs';

const run = promisify(execFile);
const sha = /^[a-f0-9]{40}$/;
async function readGitHub(args) {
  try {
    const { stdout } = await run('gh', args, { timeout: 15000, maxBuffer: 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (error) {
    if (args[0] === 'pr' && args[1] === 'checks' && [1,8].includes(error.code) && error.stdout) {
      const checks = JSON.parse(error.stdout);
      if (Array.isArray(checks) && checks.some(check => ['fail','cancel','pending'].includes(check?.bucket))) return checks;
    }
    throw error;
  }
}

export function readOpenPrChecks(url) {
  return readGitHub(['pr', 'checks', url, '--json', 'name,bucket']);
}

export function checksPass(checks) {
  return Array.isArray(checks) && checks.some(check => check?.bucket === 'pass')
    && checks.every(check => ['pass','skipping'].includes(check?.bucket));
}

export async function checkCodingDelivery(task, pr, read = readGitHub, verifiedBase = independentBase(task)) {
  const native = readNativeDelivery(task);
  const repo = native?.repo ?? task.payload?.base_repo ?? task.result?.ship_candidate?.repo;
  if (!managed.FULL_REPO.test(repo ?? '')) return 'pr_identity_mismatch';
  const branch = managed.codingBaseBranch(repo)
    ?? await read(['api', `repos/${repo}`, '--jq', '.default_branch | @json']);
  if (!managed.validBaseBranch(branch)) return 'pr_upstream_unavailable';
  const head = native?.head_sha ?? task.result?.ship_candidate?.head_sha ?? task.result?.coding_pathway_verification?.head_sha;
  const merge = pr.mergeCommit?.oid;
  if (!pr.baseRefName || !pr.headRefName || typeof pr.isCrossRepository !== 'boolean'
    || !sha.test(merge ?? '') || !sha.test(pr.headRefOid ?? '')) return 'pr_upstream_unavailable';
  if ((task.payload?.base_ref && task.payload.base_ref !== `refs/heads/${branch}`)
    || pr.state !== 'MERGED' || pr.baseRefName !== branch || !task.payload?.branch || pr.headRefName !== task.payload.branch
    || pr.isCrossRepository !== false || pr.headRefOid !== head
    || !pr.url.startsWith(`https://github.com/${repo}/pull/`)) return 'pr_identity_mismatch';
  const [checks, comparison, commit] = await Promise.all([
    read(['pr', 'checks', pr.url, '--required', '--json', 'name,bucket']),
    read(['api', `repos/${repo}/compare/${merge}...${encodeURIComponent(branch)}`, '--jq',
      '{status,ancestor:.merge_base_commit.sha}']),
    read(['api', `repos/${repo}/commits/${merge}`, '--jq', '{base:.parents[0].sha}']),
  ]);
  if (!sha.test(commit?.base ?? '') || !sha.test(comparison?.ancestor ?? '')
    || !['identical','ahead','behind','diverged'].includes(comparison?.status)
    || !Array.isArray(checks) || checks.some(check => !check?.bucket)) return 'pr_upstream_unavailable';
  if (commit.base !== verifiedBase || !['identical','ahead'].includes(comparison.status)
    || comparison.ancestor !== merge) return 'pr_identity_mismatch';
  if (!checksPass(checks)) return 'pr_evidence_pending';
  if (native && task.status === 'in_progress' && task.payload.delivery_scope !== 'pr_only'
    && !await verifyActionRuns(task, native, merge, read)) return 'pr_evidence_pending';
  return true;
}

// 原负责人交付读回若引用 Actions，核对运行原件；候选独验可能早于合并。
async function verifyActionRuns(task, delivery, merge, read) {
  const endpoints = new Set();
  for (const item of task.result.evidence) {
    if (item?.head_sha !== delivery.head_sha || item.base_sha !== delivery.base
      || item.verifier !== delivery.actor || typeof item.path !== 'string') continue;
    const url = URL.parse(item.path);
    if (!url || !['github.com','www.github.com','api.github.com'].includes(url.hostname)) continue;
    const path = url.hostname === 'api.github.com' ? url.pathname.replace(/^\/repos\//, '/') : url.pathname;
    if (!/^\/[^/]+\/[^/]+\/actions\/runs(?:\/|$)/i.test(path)) continue;
    const link = /^\/([^/]+\/[^/]+)\/actions\/runs\/([1-9]\d*)(?:\/attempts\/([1-9]\d*))?(?:\/job\/[1-9]\d*)?\/?$/i.exec(path);
    if (!link || link[1].toLowerCase() !== delivery.repo.toLowerCase()) return false;
    const [, , id, attempt] = link;
    const endpoint = `repos/${delivery.repo}/actions/runs/${id}` + (attempt ? '/attempts/'+attempt : '');
    if (endpoints.has(endpoint)) continue;
    endpoints.add(endpoint);
    const receipt = await read(['api', endpoint, '--jq',
      '{id,repository:{full_name:.repository.full_name},head_sha,status,conclusion,run_attempt}']);
    if (String(receipt?.id) !== id || (attempt && String(receipt.run_attempt) !== attempt)
      || receipt.repository?.full_name !== delivery.repo || receipt.head_sha !== merge
      || receipt.status !== 'completed' || receipt.conclusion !== 'success') return false;
  }
  return true;
}
