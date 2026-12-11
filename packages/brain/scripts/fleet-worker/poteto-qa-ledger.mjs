import managedRepositories from './managed-coding-repositories.cjs';
import { CECELIA_QA_REPO, isBuiltInQaRepository } from './poteto-qa-cases.mjs';
import { readRegisteredQaRepository } from './poteto-qa-probe.mjs';
import { createPotetoQaRunRevision } from './poteto-qa-codex.mjs';
import { issuePotetoQa, issueToonflowPostMerge } from './poteto-qa-issuer.mjs';
import { createLiveAgentsProbe, liveAgentsCriterion, liveAgentsCriterionDigest } from './poteto-qa-live-agents-probe.mjs';

export function createPotetoQaLedger({ brainUrl, brainToken, githubToken, fetchFn = globalThis.fetch,
  lookupRegisteredRepo = readRegisteredQaRepository }) {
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
    readGitHub(path) {
      return checked(new URL(path, 'https://api.github.com/'), { authorization: `Bearer ${githubToken}` });
    },
    async readPullRequest(repo, pr) {
      const builtIn = isBuiltInQaRepository(repo);
      const baseBranch = builtIn
        ? managedRepositories.codingBaseBranch(repo) : lookupRegisteredRepo(repo)?.base_branch;
      if (!baseBranch || !Number.isSafeInteger(pr) || pr <= 0) {
        throw new Error('poteto_qa_pull_invalid');
      }
      const headers = { authorization: `Bearer ${githubToken}` };
      let currentBase;
      if (!builtIn) {
        const metadata = await checked(new URL(`/repos/${repo}`, 'https://api.github.com'), headers);
        if (metadata.full_name !== repo || metadata.default_branch !== baseBranch) return null;
        const branchPath = baseBranch.split('/').map(encodeURIComponent).join('/');
        const ref = await checked(new URL(`/repos/${repo}/git/ref/heads/${branchPath}`, 'https://api.github.com'), headers);
        if (ref.ref !== `refs/heads/${baseBranch}` || ref.object?.type !== 'commit' || !/^[a-f0-9]{40}$/.test(ref.object.sha)) return null;
        currentBase = ref.object.sha;
      }
      const github = new URL(`/repos/${repo}/pulls/${pr}`, 'https://api.github.com');
      const pull = await checked(github, headers);
      if ((!builtIn && currentBase !== pull.base?.sha) || pull.base?.ref !== baseBranch || pull.head?.repo?.full_name !== repo || pull.base.repo?.full_name !== repo) return null;
      if ((repo === managedRepositories.TOONFLOW.repo || !builtIn) && pull.draft !== false) return null;
      const cecelia = repo === CECELIA_QA_REPO;
      return { repo, pr: pull.number, base: pull.base.sha, head: pull.head.sha,
        ...((!builtIn || cecelia) && { base_ref: `refs/heads/${baseBranch}` }),
        ...(cecelia && { head_ref: pull.head.ref }),
        state: pull.state === 'open' ? 'OPEN' : 'CLOSED', merged: pull.merged };
    },
    readTask(taskId) {
      return checked(new URL(`/api/brain/tasks/${encodeURIComponent(taskId)}`, brain), brainHeaders);
    },
    async writePostMergeProof({ task_id, merge_sha, merge_tree, post_merge }) {
      const url = new URL('/api/brain/internal/coding-merge/candidate/independent/post-merge', brain);
      const response = await request(url, brainHeaders, { task_id, post_merge });
      if (!response.ok) return false;
      const saved = await response.json();
      return saved.verdict === 'pass' && saved.task_id === task_id
        && saved.merge_sha === merge_sha && saved.merge_tree === merge_tree;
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

export function runManagedPotetoQa(job, { codex, ledger, signingKey, readStageApproval, liveAgentsVerifier, authorize }) {
  const runRevision = createPotetoQaRunRevision(codex);
  const prepareRunRevision = liveAgentsVerifier && (async ({ identity, criteria, acceptance, qaRun, candidateRecordedAt }) => {
    if (identity.repo !== CECELIA_QA_REPO || !acceptance.includes(liveAgentsCriterion)) {
      return runRevision;
    }
    if (!criteria.some(({ criterion }) => criterion === liveAgentsCriterion)) {
      throw Error('poteto_qa_live_agents_missing_criterion');
    }
    const context = Object.freeze({ ...identity, qa_run_id: qaRun, criterion_sha256: liveAgentsCriterionDigest });
    authorize?.();
    const { envelope, challengeDigest } = await liveAgentsVerifier.run({ context, candidateRecordedAt });
    return createPotetoQaRunRevision({
      ...codex,
      readIsolatedEvidence: createLiveAgentsProbe({ envelope, context, challengeDigest, candidateRecordedAt,
        publicKey: liveAgentsVerifier.publicKey, offline: codex.readIsolatedEvidence }),
    });
  });
  const authority = createPotetoQaLedger(ledger);
  return issuePotetoQa({ ...job, qaActor: codex.actor }, {
    ...authority, runRevision, signingKey, readStageApproval, prepareRunRevision,
    writeProof: input => {
      authorize?.();
      return authority.writeProof(input);
    },
  });
}

export function runManagedToonflowPostMerge(pin, { codex, ledger, signingKey }) {
  return issueToonflowPostMerge({ pin, qaActor: codex.actor }, {
    ...createPotetoQaLedger(ledger), runRevision: createPotetoQaRunRevision(codex), signingKey,
  });
}
