import workspacePolicy from './workspace-manager.cjs';
import { createPotetoQaRunRevision } from './poteto-qa-codex.mjs';
import { issuePotetoQa } from './poteto-qa-issuer.mjs';

export function createPotetoQaLedger({ brainUrl, brainToken, githubToken, fetchFn = globalThis.fetch }) {
  const brain = new URL(brainUrl);
  if (!['https:', 'http:'].includes(brain.protocol) || brain.username || brain.password
    || !brainToken || !githubToken) throw new Error('poteto_qa_ledger_config_invalid');

  const request = (url, headers, body) => fetchFn(url, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { accept: 'application/json', ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const brainHeaders = { 'X-Internal-Token': brainToken };
  const checked = async (url, headers) => {
    const response = await request(url, headers);
    if (!response.ok) throw new Error('poteto_qa_ledger_read_unavailable');
    return response.json();
  };

  return {
    async readPullRequest(repo, pr) {
      if (!Object.hasOwn(workspacePolicy.FLEET_REPOSITORIES, repo) || !Number.isSafeInteger(pr) || pr <= 0) {
        throw new Error('poteto_qa_pull_invalid');
      }
      const github = new URL(`/repos/${repo}/pulls/${pr}`, 'https://api.github.com');
      const pull = await checked(github, { authorization: `Bearer ${githubToken}` });
      if (pull.base?.ref !== 'main' || pull.head?.repo?.full_name !== repo || pull.base.repo?.full_name !== repo) return null;
      return { repo, pr: pull.number, base: pull.base.sha, head: pull.head.sha,
        state: pull.state === 'open' ? 'OPEN' : 'CLOSED', merged: pull.merged };
    },
    readTask(taskId) {
      return checked(new URL(`/api/brain/tasks/${encodeURIComponent(taskId)}`, brain), brainHeaders);
    },
    async readAuthority(identity){
      const {task_id,repo,pr,base,head}=identity;
      const url=new URL('/api/brain/internal/coding-merge/candidate/authority',brain);
      url.search=new URLSearchParams({repo,pr:String(pr),base,head}).toString();
      const result=await checked(url,brainHeaders);
      if(result?.verdict!=='pass'||result.task_id!==task_id||result.repo!==repo||result.pr!==pr||result.head!==head
        ||result.base!==base||!Object.hasOwn(result,'authority'))throw Error('poteto_qa_ledger_authority_unconfirmed');
      return result.authority;
    },
    async writeProof({ task_id, expected, independent_e2e }) {
      const { repo, pr, base, head } = expected;
      const url = new URL('/api/brain/internal/coding-merge/candidate/independent', brain);
      url.search = new URLSearchParams({ repo, pr: String(pr), base, head }).toString();
      const response = await request(url, brainHeaders, { independent_e2e });
      if (!response.ok) return false;
      const readback = await response.json();
      return readback.verdict === 'pass' && readback.task_id === task_id && readback.repo === repo
        && readback.pr === pr && readback.independent?.base === base && readback.independent?.head === head;
    },
  };
}

export function runManagedPotetoQa(job, { codex, ledger, signingKey }) {
  return issuePotetoQa({ ...job, qaActor: codex.actor }, {
    ...createPotetoQaLedger(ledger), runRevision: createPotetoQaRunRevision(codex), signingKey,
  });
}
