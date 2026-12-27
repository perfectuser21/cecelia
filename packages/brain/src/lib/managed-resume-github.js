const sha = /^[a-f0-9]{40}$/;
const repoPattern = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const branchPattern = /^cp-[A-Za-z0-9._-]{1,120}$/;
const deny = () => { throw Object.assign(Error('MANAGED_RESUME_REMOTE_UNCONFIRMED'), { code: 'MANAGED_RESUME_REMOTE_UNCONFIRMED' }); };

/** read 必须对不存在的分支返回 null；其他读取失败应抛错。 */
export async function verifyManagedResumeGithub({repo, branch, base}, read) {
  if (!repoPattern.test(repo ?? '') || !branchPattern.test(branch ?? '') || !sha.test(base ?? '')) deny();
  const owner = repo.split('/')[0];
  const [ref, pulls, main] = await Promise.all([
    read(`repos/${repo}/git/ref/heads/${branch}`),
    read(`repos/${repo}/pulls?state=all&head=${owner}:${branch}&per_page=100`),
    read(`repos/${repo}/branches/main`),
  ]);
  // 满页可能有后续结果，不能视为完整结果。只允许不存在分支或分支仍在原基线。
  if (!sha.test(main?.commit?.sha ?? '') || (ref !== null && ref?.object?.sha !== base) || !Array.isArray(pulls) || pulls.length !== 0) deny();
  const head = main.commit.sha;
  if (head !== base) {
    const comparison = await read(`repos/${repo}/compare/${base}...${head}`);
    if (comparison?.base_commit?.sha !== base || comparison?.merge_base_commit?.sha !== base
      || !['ahead','identical'].includes(comparison.status)) deny();
  }
  return {repo, branch, base, main:head, branch_present: ref !== null};
}

export async function readManagedResumeGithub(input, {tokenFn, fetchFn = globalThis.fetch} = {}) {
  const resolveToken = tokenFn ?? (await import('../github-credentials.js')).resolveGitHubToken;
  const token = await resolveToken();
  if (!token) deny();
  const signal = AbortSignal.timeout(3000);
  return verifyManagedResumeGithub(input, async endpoint => {
    const target = new URL('https://api.github.com');
    const [pathname, search = ''] = endpoint.split('?');
    target.pathname = '/' + pathname;
    target.search = search;
    const response = await fetchFn(target, {method:'GET', redirect:'error', signal,
      headers:{Accept:'application/vnd.github+json', Authorization:`Bearer ${token}`}});
    if (response.status === 404 && pathname.includes('/git/ref/heads/')) return null;
    if (!response.ok || response.headers?.get('link')?.includes('rel="next"')) deny();
    return response.json();
  });
}
