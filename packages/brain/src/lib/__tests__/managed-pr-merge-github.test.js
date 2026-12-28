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
 expect(calls.filter(call=>call.init.method==='PUT')).toHaveLength(1);
});
