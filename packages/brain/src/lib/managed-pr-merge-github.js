import { resolveGitHubToken } from '../github-credentials.js';
const sha=value=>typeof value==='string'&&value.length===40&&/^[a-f0-9]{40}$/.test(value);
const fail=()=>{throw Error('MANAGED_PR_MERGE_UNCONFIRMED');};
async function github(path,{method='GET',body,...deps}={}) {
 if((process.env.NODE_ENV==='test'||process.env.VITEST||process.env.NODE_TEST_CONTEXT)&&(!deps.tokenFn||!deps.fetchFn))fail();
 if(typeof path!=='string'||/[^\x20-\x7e]/.test(path)
  ||(method==='PUT'?!/^pulls\/[1-9][0-9]*\/merge$/.test(path)
   :method!=='GET'||!/^(?:pulls\/[1-9][0-9]*|git\/commits\/[a-f0-9]{40})$/.test(path)))fail();
 const target=new URL('https://api.github.com');target.pathname=`/repos/perfectuser21/cecelia/${path}`;
 const token=await (deps.tokenFn??resolveGitHubToken)();if(!token)fail();
 const response=await (deps.fetchFn??globalThis.fetch)(target,{method,redirect:'error',signal:AbortSignal.timeout(15000),
  headers:{authorization:`Bearer ${token}`,accept:'application/vnd.github+json',...(body?{'content-type':'application/json'}:{})},
  ...(body?{body:JSON.stringify(body)}:{})});
 if(!response.ok)fail();return response.json();
}
export async function submitManagedPrMerge({repo,pr,head},deps={}) {
 if(repo!=='perfectuser21/cecelia'||!Number.isSafeInteger(pr)||pr<1||!sha(head))fail();
 const r=await github(`pulls/${pr}/merge`,{...deps,method:'PUT',body:{sha:head,merge_method:'squash'}});
 if(r?.merged!==true||!sha(r.sha))fail();return {merge_sha:r.sha};
}
export async function verifyManagedPrMerge({repo,pr,head,branch,main,merge_sha},deps={}) {
 if(repo!=='perfectuser21/cecelia'||!Number.isSafeInteger(pr)||pr<1||![head,main,merge_sha].every(sha))fail();
 const pull=await github(`pulls/${pr}`,deps);
 if(pull?.number!==pr||pull.html_url!==`https://github.com/${repo}/pull/${pr}`||pull.state!=='closed'||pull.merged!==true
  ||pull.head?.sha!==head||pull.head?.ref!==branch||pull.head?.repo?.full_name!==repo
  ||pull.base?.ref!=='main'||pull.base?.repo?.full_name!==repo||pull.merge_commit_sha!==merge_sha)fail();
 const [merge,source]=await Promise.all([github(`git/commits/${merge_sha}`,deps),github(`git/commits/${head}`,deps)]);
 if(merge?.sha!==merge_sha||merge.parents?.length!==1||merge.parents[0]?.sha!==main
  ||!sha(merge.tree?.sha)||source?.sha!==head||source.tree?.sha!==merge.tree.sha)fail();
 return {merge_sha};
}
