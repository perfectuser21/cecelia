import { resolveGitHubToken } from '../github-credentials.js';

const ROOT = 'https://api.github.com/repos/perfectuser21/zenithjoy-workspace';
const commit = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

export async function verifyWorkspaceMain({ previous, revision }, {
  fetchFn = globalThis.fetch, resolveToken = resolveGitHubToken,
} = {}) {
  if (!commit(previous) || !commit(revision) || previous === revision) return false;
  try {
    const token = await resolveToken();
    const signal = AbortSignal.timeout(10000);
    async function read(path) {
      const response = await fetchFn(ROOT + path, {
        redirect: 'error', signal,
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` },
      });
      return response.ok ? response.json() : null;
    }
    const comparison = await read(`/compare/${previous}...${revision}?per_page=1`);
    if (comparison?.status !== 'ahead' || comparison.base_commit?.sha !== previous
      || comparison.merge_base_commit?.sha !== previous) return false;
    const main = await read('/git/ref/heads/main');
    return main?.ref === 'refs/heads/main' && main.object?.type === 'commit' && main.object.sha === revision;
  } catch {
    return false;
  }
}
