import { pathToFileURL } from 'node:url';

const CONTEXT = 'poteto/candidate';
const INDEPENDENT_CONTEXT = 'poteto/independent-e2e-v1';
const SHA = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export async function checkPotetoMergeCandidate({
  repo, number, githubToken, brainToken, fetchFn = globalThis.fetch, independent = false,
}) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? '')
    || !/^[1-9][0-9]{0,8}$/.test(String(number ?? '')) || !githubToken || !brainToken) {
    throw Error('POTETO_MERGE_CONFIG_INVALID');
  }
  const prNumber = Number(number);
  const url = `https://api.github.com/repos/${repo}/pulls/${prNumber}`;
  async function github(target, data) {
    const response = await fetchFn(target, {
      method: data ? 'POST' : 'GET',
      redirect: 'error',
      headers: { authorization: `Bearer ${githubToken}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
      ...(data ? { body: JSON.stringify(data) } : {}),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw Error('POTETO_MERGE_GITHUB_UNAVAILABLE');
    if (data) {
      await response.body?.cancel();
      return null;
    }
    return response.json();
  }
  const pr = await github(url);
  if (pr?.number !== prNumber || pr.state !== 'open' || pr.base?.ref !== 'main'
    || pr.base?.repo?.full_name !== repo || pr.head?.repo?.full_name !== repo || !SHA.test(pr.head?.sha ?? '')
    || (independent && !SHA.test(pr.base.sha ?? ''))) {
    throw Error('POTETO_MERGE_PR_INVALID');
  }
  const head = pr.head.sha;
  const base = pr.base.sha;
  const context = independent ? INDEPENDENT_CONTEXT : CONTEXT;
  const statusUrl = `https://api.github.com/repos/${repo}/statuses/${head}`;
  const status = (state, description) => github(statusUrl, { context, state, description });
  await status('pending', '核验原任务与当前候选提交');
  const brain = new URL('http://100.79.41.61:5221/api/brain/internal/coding-merge/candidate');
  if (independent) brain.pathname += '/independent';
  brain.search = new URLSearchParams({ repo, pr: String(prNumber), head, ...(independent ? { base } : {}) }).toString();
  let verdict;
  try {
    const response = await fetchFn(brain.href, {
      redirect: 'error', signal: AbortSignal.timeout(12000), headers: { 'X-Internal-Token': brainToken },
    });
    if (response.status === 409) {
      await response.body?.cancel();
      verdict = 'blocked';
    } else if (response.ok) {
      const proof = await response.json();
      const qa = proof?.independent;
      verdict = proof?.verdict === 'pass' && proof.repo === repo && proof.pr === prNumber && proof.head === head
        && UUID.test(proof.task_id ?? '') && SHA.test(proof.source_revision ?? '')
        && (!independent || (qa?.base === base && qa.head === head && UUID.test(qa.qa_run_id ?? '')
          && ['PASS', 'PASS+NOTES'].includes(qa.verdict)))
        && /^[a-z][a-z0-9-]{0,63}$/.test(proof.playbook ?? '') ? 'pass' : 'unverified';
    }
    if (verdict === 'pass') {
      const confirmed = await github(url);
      if (confirmed?.head?.sha !== head || confirmed.state !== 'open' || confirmed.number !== prNumber
        || confirmed.base?.ref !== 'main' || confirmed.base.repo?.full_name !== repo
        || confirmed.head.repo?.full_name !== repo || (independent && confirmed.base.sha !== base)) verdict = 'superseded';
    }
  } catch {
    verdict = 'unverified';
  }
  if (verdict !== 'pass') {
    await status(verdict === 'blocked' || verdict === 'superseded' ? 'failure' : 'error',
      verdict === 'superseded' ? 'PR 提交已变化' : '原单或验收凭证未通过');
    throw Error('POTETO_MERGE_CANDIDATE_UNVERIFIED');
  }
  await status('success', '已核对原单、Poteto 方法、验收证据与当前提交');
  return { repo, pr: prNumber, head, ...(independent ? { base } : {}), context };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const checked = await checkPotetoMergeCandidate({
      repo: process.env.GITHUB_REPOSITORY,
      number: process.env.POTETO_PR_NUMBER,
      githubToken: process.env.GH_TOKEN,
      brainToken: process.env.CECELIA_INTERNAL_TOKEN,
      independent: process.env.POTETO_INDEPENDENT_SHADOW === '1',
    });
    console.log(JSON.stringify(checked));
  } catch (error) {
    console.error(/^POTETO_MERGE_[A-Z_]+$/.test(error.message) ? error.message : 'POTETO_MERGE_FAILED');
    process.exitCode = 1;
  }
}
