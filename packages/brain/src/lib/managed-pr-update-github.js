import { resolveGitHubToken } from '../github-credentials.js';
const sha=/^[a-f0-9]{40}$/;
const fail=()=>{throw Error('MANAGED_PR_UPDATE_UNCONFIRMED');};
async function request(repo,path,method='GET',body,deps={}) {
 if((process.env.NODE_ENV==='test'||process.env.VITEST||process.env.NODE_TEST_CONTEXT)&&(!deps.tokenFn||!deps.fetchFn))fail();
 const {tokenFn=resolveGitHubToken,fetchFn=globalThis.fetch}=deps;
 if(repo!=='perfectuser21/cecelia')fail();
 if(method==='PUT'?!/^pulls\/[1-9][0-9]*\/update-branch$/.test(path)
  :method!=='GET'||!/^(?:git\/commits\/[a-f0-9]{40}|compare\/[a-f0-9]{40}\.\.\.[a-f0-9]{40})$/.test(path))fail();
 const target=new URL('https://api.github.com');target.pathname=`/repos/perfectuser21/cecelia/${path}`;
 const token=await tokenFn();if(!token)fail();
 const res=await fetchFn(target,{method,redirect:'error',signal:AbortSignal.timeout(10000),
  headers:{Accept:'application/vnd.github+json',Authorization:`Bearer ${token}`,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
 if(method==='PUT'&&[403,422].includes(res.status)&&res.ok===false)return {status:'rejected',http_status:res.status};
 if(!res.ok)fail();if(method==='PUT')return {status:'submitted'};return res.json();
}
export async function submitManagedPrUpdate({repo,number,head},deps) {
 if(!Number.isSafeInteger(number)||number<1||!sha.test(head??''))fail();
 return request(repo,`pulls/${number}/update-branch`,'PUT',{expected_head_sha:head},deps);
}
export async function readManagedPrUpdateCommit({repo,head},deps) {
 if(!sha.test(head??''))fail();const commit=await request(repo,`git/commits/${head}`,'GET',undefined,deps);
 if(commit?.sha!==head||!Array.isArray(commit.parents)||!commit.parents.every(p=>sha.test(p?.sha??'')))fail();
 return {sha:head,parents:commit.parents.map(p=>p.sha)};
}
export async function isManagedPrUpdateAncestor({repo,ancestor,head},deps) {
 if(!sha.test(ancestor??'')||!sha.test(head??''))fail();
 const c=await request(repo,`compare/${ancestor}...${head}`,'GET',undefined,deps);
 return c?.base_commit?.sha===ancestor&&c?.merge_base_commit?.sha===ancestor&&['ahead','identical'].includes(c.status);
}
