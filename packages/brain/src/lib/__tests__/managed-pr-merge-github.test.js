import {afterEach,expect,it,vi} from 'vitest';
const secret=vi.hoisted(()=>vi.fn());
vi.mock('../../github-credentials.js',()=>({resolveGitHubToken:secret}));
import {submitManagedPrMerge,verifyManagedPrMerge} from '../managed-pr-merge-github.js';
const repo='perfectuser21/cecelia',pr=42,head='a'.repeat(40),main='b'.repeat(40),merge='c'.repeat(40),tree='d'.repeat(40),branch='cp-test';
afterEach(()=>{vi.unstubAllGlobals();secret.mockReset();});
it('漏注入网络依赖时拒绝，绝不解析凭据或调用真实 fetch',async()=>{
 const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
 await expect(submitManagedPrMerge({repo,pr,head})).rejects.toThrow();expect(secret).not.toHaveBeenCalled();expect(fetch).not.toHaveBeenCalled();
});
it('只发一次 HEAD CAS squash，验真实 PR、父提交和 tree',async()=>{
 const calls=[];const fetchFn=async(url,init)=>{calls.push({url:String(url),init});const path=new URL(url).pathname;
  const body=path.endsWith('/merge')?{merged:true,sha:merge}:path.endsWith(`/pulls/${pr}`)?{number:pr,html_url:`https://github.com/${repo}/pull/${pr}`,state:'closed',merged:true,
   head:{sha:head,ref:branch,repo:{full_name:repo}},base:{ref:'main',repo:{full_name:repo}},merge_commit_sha:merge}
   :path.endsWith(merge)?{sha:merge,parents:[{sha:main}],tree:{sha:tree}}:{sha:head,tree:{sha:tree}};
  return {ok:true,json:async()=>body};};
 const deps={tokenFn:async()=> 'fixture',fetchFn};expect(await submitManagedPrMerge({repo,pr,head},deps)).toEqual({merge_sha:merge});
 expect(JSON.parse(calls[0].init.body)).toEqual({sha:head,merge_method:'squash'});
 expect(await verifyManagedPrMerge({repo,pr,head,branch,main,merge_sha:merge},deps)).toEqual({merge_sha:merge});
 expect(calls.map(call=>[call.init.method,call.url])).toEqual([
  ['PUT',`https://api.github.com/repos/${repo}/pulls/${pr}/merge`],
  ['GET',`https://api.github.com/repos/${repo}/pulls/${pr}`],
  ['GET',`https://api.github.com/repos/${repo}/git/commits/${merge}`],
  ['GET',`https://api.github.com/repos/${repo}/git/commits/${head}`],
 ]);
 expect(calls.every(call=>call.init.redirect==='error')).toBe(true);
});
it('非法仓库、PR、摘要和请求方法在凭据与网络之前拒绝',async()=>{
 const tokenFn=vi.fn(async()=> 'fixture'),fetchFn=vi.fn();const deps={tokenFn,fetchFn};
 for(const value of ['perfectuser21/cecelia@attacker.invalid','perfectuser21/cecelia/../../other','https://attacker.invalid'])
  await expect(submitManagedPrMerge({repo:value,pr,head},deps)).rejects.toThrow();
 for(const value of [0,-1,1.1,'42','42/merge','42\n'])
  await expect(submitManagedPrMerge({repo,pr:value,head},deps)).rejects.toThrow();
 for(const value of ['../'+head,head+'\n',head.toUpperCase()])
  await expect(submitManagedPrMerge({repo,pr,head:value},deps)).rejects.toThrow();
 await expect(verifyManagedPrMerge({repo,pr,head,branch,main,merge_sha:merge},{...deps,method:'POST'})).rejects.toThrow();
 expect(tokenFn).not.toHaveBeenCalled();expect(fetchFn).not.toHaveBeenCalled();
});
