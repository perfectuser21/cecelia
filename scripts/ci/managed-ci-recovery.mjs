import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const ceceliaRepository = 'perfectuser21/cecelia';
const workspaceCi = {
  repo: 'perfectuser21/zenithjoy-workspace',
  workflowId: 248866843,
  path: '.github/workflows/ci-l3-code.yml',
};
const sha = /^[a-f0-9]{40}$/;
const branchName = /^cp-[A-Za-z0-9_-]{1,120}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const positive = value => Number.isSafeInteger(value) && value > 0;
const recoveryUrl = 'http://100.79.41.61:5221/api/brain/internal/coding-merge/recover-ci';

function isTrustedWorkflow(repo, run) {
  return repo === ceceliaRepository || (repo === workspaceCi.repo
    && run?.workflow_id === workspaceCi.workflowId && run.path === workspaceCi.path
    && run.status === 'completed' && run.repository?.full_name === repo);
}

export async function wakeManagedCiRecovery({ repo, run, githubToken, brainToken, fetchFn = fetch, wait = delay, now = Date.now }) {
  if (!isTrustedWorkflow(repo, run) || run?.event !== 'pull_request' || run.conclusion !== 'failure'
    || run.head_repository?.full_name !== repo || !sha.test(run.head_sha ?? '') || !branchName.test(run.head_branch ?? '')
    || ![run.id, run.run_attempt].every(positive) || !githubToken || !brainToken) {
    throw Error('MANAGED_CI_RECOVERY_INPUT_INVALID');
  }
  const deadline = now() + 9 * 60 * 1000;
  const pullUrl = new URL(`https://api.github.com/repos/${repo}/pulls`);
  pullUrl.search = new URLSearchParams({ state: 'open', base: 'main', per_page: '2',
    head: `${repo.split('/')[0]}:${run.head_branch}` });
  const response = await fetchFn(pullUrl.href, {
    redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { authorization: `Bearer ${githubToken}`, accept: 'application/vnd.github+json' },
  });
  if (!response.ok) throw Error('MANAGED_CI_RECOVERY_GITHUB_UNAVAILABLE');
  const pulls = await response.json();
  if (!Array.isArray(pulls)) throw Error('MANAGED_CI_RECOVERY_GITHUB_UNAVAILABLE');
  if (pulls.length !== 1) return { outcome: 'no_current_candidate' };
  const [pr] = pulls;
  if (!positive(pr?.number) || pr.state !== 'open' || pr.draft !== false || pr.head?.ref !== run.head_branch
    || pr.head.repo?.full_name !== repo || pr.head.sha !== run.head_sha
    || pr.base?.ref !== 'main' || pr.base.repo?.full_name !== repo) return { outcome: 'no_current_candidate' };

  const body = JSON.stringify({ repo, pr: pr.number, head: run.head_sha, run: run.id, attempt: run.run_attempt });
  for (let retry = 0; retry < 12; retry++) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    const result = await fetchFn(recoveryUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Math.min(60000, remaining)), body,
      headers: { 'X-Internal-Token': brainToken, 'content-type': 'application/json' },
    }).catch(() => null);
    const receipt = await result?.json().catch(() => null);
    if (!result || (!receipt && [202, 409, 503].includes(result.status))) {
      // A lost response can follow a successful reservation. Read back the same event.
    } else if (result.status === 202 && receipt?.repo === repo && receipt.pr === pr.number && receipt.head === run.head_sha
      && uuid.test(receipt.run_id ?? '')) {
      if (receipt.status === 'launched') return receipt;
      if (receipt.status !== 'reserved') throw Error('MANAGED_CI_RECOVERY_RECEIPT_UNAVAILABLE');
    } else if (result.status === 409 && ['MANAGED_CI_RECOVERY_INELIGIBLE', 'MANAGED_CI_FAILURE_UNVERIFIED',
      'MANAGED_CI_RECOVERY_ALREADY_RESERVED'].includes(receipt?.code)) {
      return { outcome: receipt.code };
    } else if (!((result.status === 409 && receipt?.code === 'MANAGED_CI_RECOVERY_OLD_RUN_UNCONFIRMED')
      || (result.status === 503 && (receipt?.code === 'MANAGED_CI_RECOVERY_UNAVAILABLE' || receipt?.error === 'draining')))) {
      throw Error('MANAGED_CI_RECOVERY_RECEIPT_UNAVAILABLE');
    }
    const cooldown = Math.min(30000, deadline - now());
    if (retry < 11 && cooldown > 0) await wait(cooldown);
  }
  throw Error('MANAGED_CI_RECOVERY_DEADLINE');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
    const receipt = await wakeManagedCiRecovery({ repo: process.env.GITHUB_REPOSITORY, run: event.workflow_run,
      githubToken: process.env.GH_TOKEN, brainToken: process.env.CECELIA_INTERNAL_TOKEN });
    console.log(JSON.stringify(receipt));
  } catch (error) {
    console.error(error?.message === 'MANAGED_CI_RECOVERY_DEADLINE'
      ? error.message : 'MANAGED_CI_RECOVERY_UNCONFIRMED');
    process.exitCode = 1;
  }
}
