const sourceQuery = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){
  nameWithOwner isArchived viewerPermission defaultBranchRef{name target{oid}}}}`;
const permittedToWrite = new Set(['ADMIN', 'MAINTAIN', 'WRITE']);

export async function readInvestigationSource(repo) {
  const [owner, name] = repo.split('/');
  try {
    const { resolveGitHubToken } = await import('../github-credentials.js');
    const token = await resolveGitHubToken();
    const response = await fetch('https://api.github.com/graphql', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: sourceQuery, variables: { owner, name } }),
    });
    if (!response.ok) return null;
    const { data, errors } = await response.json();
    const record = data?.repository;
    const ref = record?.defaultBranchRef;
    if (errors?.length || record?.nameWithOwner?.toLowerCase() !== repo || record.isArchived !== false
      || !permittedToWrite.has(record.viewerPermission) || !ref?.name || !/^[a-f0-9]{40}$/.test(ref.target?.oid)) return null;
    return { base_ref: 'refs/heads/' + ref.name, base_sha: ref.target.oid };
  } catch {
    return null;
  }
}
