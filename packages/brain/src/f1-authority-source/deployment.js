import {resolveGitHubToken} from '../github-credentials.js';
import {F1_IDENTITY, readF1AuthorityForTask, readF1Registry, registerF1AuthoritySource} from './source.js';

const fail = () => { throw Error('F1_DEPLOYMENT_UNVERIFIED'); };

async function mainRun(revision) {
  const repo = F1_IDENTITY.repo;
  const url = new URL(`https://api.github.com/repos/${repo}/actions/workflows/implementation-impact.yml/runs`);
  url.search = new URLSearchParams({branch:'main', event:'push', head_sha:revision, per_page:'100'});
  const token = await resolveGitHubToken();
  const response = await fetch(url.href, {
    redirect:'error', signal:AbortSignal.timeout(15000),
    headers:{Accept:'application/vnd.github+json', Authorization:`Bearer ${token}`},
  });
  if (!response.ok) fail();
  const {total_count, workflow_runs} = await response.json();
  if (total_count !== 1 || !Array.isArray(workflow_runs) || workflow_runs.length !== 1) fail();
  const [run] = workflow_runs;
  if (run?.repository?.full_name !== repo || run.name !== 'Implementation impact'
      || run.path !== '.github/workflows/implementation-impact.yml'
      || run.head_branch !== 'main' || run.event !== 'push' || run.head_sha !== revision
      || run.status !== 'completed' || run.conclusion !== 'success'
      || !Number.isSafeInteger(run.id) || run.id < 1) fail();
  return run.id;
}

export async function confirmDeployedF1(pool, revision, checkSettlement) {
  await checkSettlement();
  const read = () => readF1AuthorityForTask(pool, {canonical_f1_required:true});
  let authority;
  try {
    authority = await read();
  } catch (error) {
    if (error.code !== 'F1_AUTHORITY_UNAVAILABLE') throw error;
    const registry = await readF1Registry(pool);
    const runId = await mainRun(revision);
    await checkSettlement();
    const result = await registerF1AuthoritySource(pool, {
      revision, expected_registry_sha256:registry.registry_sha256,
      actor:'brain-deploy:ci-main', mode:'trusted_main', main_run_id:runId,
    });
    authority = await read();
    if (authority.revision !== revision || authority.digest !== result.authority.digest) fail();
  }
  if (authority?.admission_only !== false) fail();
  await checkSettlement();
  return {status:'verified', runtime_sha:revision, revision:authority.revision, digest:authority.digest};
}
