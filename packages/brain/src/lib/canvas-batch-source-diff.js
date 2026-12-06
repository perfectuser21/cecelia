import { CANVAS_INITIAL_VERSION, canvasSourceFailure } from './canvas-batch-source-policy.js';

const SHA = /^[a-f0-9]{40}$/;

export async function readCanvasDiff(head, {
  fetchFn = globalThis.fetch,
  resolveToken = async () => (await import('../github-credentials.js')).resolveGitHubToken(),
} = {}, version = CANVAS_INITIAL_VERSION) {
  const { repo, revision } = version.identity;
  if (!SHA.test(head ?? '') || head === revision) {
    throw canvasSourceFailure('canvas_diff_head_invalid', 400);
  }
  let comparison;
  try {
    const token = await resolveToken();
    const response = await fetchFn(
      `https://api.github.com/repos/${repo}/compare/${revision}...${head}?per_page=100`,
      {
        redirect: 'error',
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!response.ok) throw new Error(String(response.status));
    comparison = await response.json();
  } catch {
    throw canvasSourceFailure('canvas_diff_git_unavailable', 503);
  }
  const { commits, files } = comparison ?? {};
  if (comparison?.status !== 'ahead' || comparison.base_commit?.sha !== revision
    || comparison.merge_base_commit?.sha !== revision
    || !Array.isArray(commits) || !commits.length || commits.length > 100
    || comparison.total_commits !== commits.length || comparison.ahead_by !== commits.length
    || comparison.behind_by !== 0 || commits.at(-1)?.sha !== head
    || !Array.isArray(files) || !files.length || files.length >= 300) {
    throw canvasSourceFailure('canvas_diff_unverified');
  }
  const paths = new Set();
  for (const file of files) {
    if (typeof file?.filename !== 'string' || !file.filename
      || !['added', 'removed', 'modified', 'renamed', 'copied', 'changed'].includes(file.status)) {
      throw canvasSourceFailure('canvas_diff_unverified');
    }
    paths.add(file.filename);
    if (file.status === 'renamed' || file.status === 'copied' || file.previous_filename !== undefined) {
      if (typeof file.previous_filename !== 'string' || !file.previous_filename) {
        throw canvasSourceFailure('canvas_diff_unverified');
      }
      paths.add(file.previous_filename);
    }
  }
  return { comparison, files, paths: [...paths].sort(), tree: commits.at(-1)?.commit?.tree?.sha };
}

export async function readCanvasDiffPaths(head, options = {}, version = CANVAS_INITIAL_VERSION) {
  return (await readCanvasDiff(head, options, version)).paths;
}
