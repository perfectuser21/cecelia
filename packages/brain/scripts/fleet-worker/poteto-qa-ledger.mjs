import managedRepositories from './managed-coding-repositories.cjs';
import { CECELIA_QA_REPO, isBuiltInQaRepository } from './poteto-qa-cases.mjs';
import { readCaseAuthorQaManifest, readRegisteredQaRepository } from './poteto-qa-probe.mjs';
import { createPotetoQaRunRevision } from './poteto-qa-codex.mjs';
import { issuePotetoQa, issueToonflowPostMerge } from './poteto-qa-issuer.mjs';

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
    async readGitHub(path) {
      if (typeof path !== 'string' || !(path.startsWith('/') || path.startsWith('repos/')) || path.startsWith('//') || path.includes('\\'))
        throw new Error('poteto_qa_ledger_read_unavailable');
      const url = new URL(path.startsWith('/') ? path : `/${path}`, 'https://api.github.com/');
      if (url.origin !== 'https://api.github.com') throw new Error('poteto_qa_ledger_read_unavailable');
      const response = await request(url, { authorization: `Bearer ${githubToken}` });
      if (!response.ok || !response.body) throw new Error('poteto_qa_ledger_read_unavailable');
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) throw new Error('poteto_qa_ledger_read_unavailable');
        chunks.push(chunk);
      }
      try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))); }
      catch { throw new Error('poteto_qa_ledger_read_unavailable'); }
    },
    async readPullRequest(repo, pr, { requireLiveBase = false } = {}) {
      const builtIn = isBuiltInQaRepository(repo);
      const checkLiveBase = requireLiveBase || !builtIn || repo === managedRepositories.WORKSPACE_REPO;
      const baseBranch = builtIn
        ? managedRepositories.codingBaseBranch(repo) : lookupRegisteredRepo(repo)?.base_branch;
      if (!baseBranch || !Number.isSafeInteger(pr) || pr <= 0) {
        throw new Error('poteto_qa_pull_invalid');
      }
      const headers = { authorization: `Bearer ${githubToken}` };
      let currentBase;
      if (checkLiveBase) {
        const metadata = await checked(new URL(`/repos/${repo}`, 'https://api.github.com'), headers);
        if (metadata.full_name !== repo || metadata.default_branch !== baseBranch) return null;
        const branchPath = baseBranch.split('/').map(encodeURIComponent).join('/');
        const ref = await checked(new URL(`/repos/${repo}/git/ref/heads/${branchPath}`, 'https://api.github.com'), headers);
        if (ref.ref !== `refs/heads/${baseBranch}` || ref.object?.type !== 'commit' || !/^[a-f0-9]{40}$/.test(ref.object.sha)) return null;
        currentBase = ref.object.sha;
      }
      const github = new URL(`/repos/${repo}/pulls/${pr}`, 'https://api.github.com');
      const pull = await checked(github, headers);
      if ((checkLiveBase && currentBase !== pull.base?.sha) || pull.base?.ref !== baseBranch || pull.head?.repo?.full_name !== repo || pull.base.repo?.full_name !== repo) return null;
      if ((repo === managedRepositories.TOONFLOW.repo || checkLiveBase) && pull.draft !== false) return null;
      const headedRepo = repo === CECELIA_QA_REPO || repo === managedRepositories.WORKSPACE_REPO;
      return { repo, pr: pull.number, base: pull.base.sha, head: pull.head.sha, changed_files: pull.changed_files,
        ...((!builtIn || headedRepo) && { base_ref: `refs/heads/${baseBranch}` }),
        ...(headedRepo && { head_ref: pull.head.ref }),
        state: pull.state === 'open' ? 'OPEN' : 'CLOSED', merged: pull.merged };
    },
    readTask(taskId) {
      return checked(new URL(`/api/brain/tasks/${encodeURIComponent(taskId)}`, brain), brainHeaders);
    },
    async readAuthority(identity){
      const {task_id,repo,pr,base,head}=identity;
      if (repo !== CECELIA_QA_REPO) return null;
      const url=new URL('/api/brain/internal/coding-merge/candidate/authority',brain);
      url.search=new URLSearchParams({repo,pr:String(pr),base,head}).toString();
      const result=await checked(url,brainHeaders);
      if(result?.verdict!=='pass'||result.task_id!==task_id||result.repo!==repo||result.pr!==pr||result.head!==head
        ||result.base!==base||!Object.hasOwn(result,'authority'))throw Error('poteto_qa_ledger_authority_unconfirmed');
      return result.authority;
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

export function directCliProfile(pin, pending, readManifest = readCaseAuthorQaManifest, plan) {
  const workspace = pin.repo === managedRepositories.WORKSPACE_REPO && pin.development_run_id === null;
  if ((!workspace && pin.repo !== CECELIA_QA_REPO) || (pending.length && !(workspace && plan))) return null;
  const driver = readManifest(pin.repo);
  if (pin.phase !== undefined || driver?.repo !== pin.repo
    || typeof driver.image !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(driver.image)) {
    throw Error('direct_qa_scope_mismatch');
  }
  return { repo: pin.repo, image: driver.image };
}

export function runManagedPotetoQa(job, { codex, ledger, signingKey, readStageApproval, readManifest, runSession }) {
  return issuePotetoQa({ ...job, qaActor: codex.actor }, {
    ...createPotetoQaLedger(ledger), runRevision: createPotetoQaRunRevision(codex), signingKey, readStageApproval,
    readIsolatedEvidence: codex.readIsolatedEvidence,
    selectDirectCli(pending, plan, workspace) {
      if (job.pin.repo === managedRepositories.WORKSPACE_REPO && !workspace) return;
      const driver = directCliProfile(job.pin, pending, readManifest, plan);
      if (driver) return { image: driver.image, runSession };
    },
  });
}

export function runManagedToonflowPostMerge(pin, { codex, ledger, signingKey }) {
  return issueToonflowPostMerge({ pin, qaActor: codex.actor }, {
    ...createPotetoQaLedger(ledger), runRevision: createPotetoQaRunRevision(codex), signingKey,
  });
}
