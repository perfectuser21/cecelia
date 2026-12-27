import { afterEach,beforeEach,expect,it,vi } from 'vitest';
vi.mock('../../github-credentials.js',()=>({resolveGitHubToken:vi.fn(async()=>{throw Error('test credentials prohibited');})}));
beforeEach(()=>{vi.clearAllMocks();vi.stubGlobal('fetch',vi.fn(async()=>{throw Error('test network prohibited');}));});
afterEach(()=>vi.unstubAllGlobals());
import { submitManagedPrUpdate,readManagedPrUpdateCommit,isManagedPrUpdateAncestor } from '../managed-pr-update-github.js';
it('官方更新请求仅携带旧 head CAS，且身份与双父由响应读回',async()=>{
 const head='a'.repeat(40),main='b'.repeat(40),next='c'.repeat(40),seen=[];
 const fetchFn=async(url,options)=>{seen.push({url:String(url),options});return {ok:true,json:async()=>String(url).includes('/update-branch')?{}:
  String(url).includes('/compare/')?{base_commit:{sha:main},merge_base_commit:{sha:main},status:'ahead'}:{sha:next,parents:[{sha:head},{sha:main}]}};};
 const deps={tokenFn:async()=> 'fixture-token',fetchFn};
 await submitManagedPrUpdate({repo:'perfectuser21/cecelia',number:7,head},deps);
 expect(seen[0].url).toBe('https://api.github.com/repos/perfectuser21/cecelia/pulls/7/update-branch');
 expect(seen[0].options.method).toBe('PUT');expect(JSON.parse(seen[0].options.body)).toEqual({expected_head_sha:head});
 expect(await readManagedPrUpdateCommit({repo:'perfectuser21/cecelia',head:next},deps)).toEqual({sha:next,parents:[head,main]});
 expect(await isManagedPrUpdateAncestor({repo:'perfectuser21/cecelia',ancestor:main,head:next},deps)).toBe(true);
});
it('测试未显式注入时在读取凭据或网络前失败',async()=>{
 const credentials=await import('../../github-credentials.js');
 await expect(submitManagedPrUpdate({repo:'perfectuser21/cecelia',number:7,head:'a'.repeat(40)})).rejects.toThrow('MANAGED_PR_UPDATE_UNCONFIRMED');
 expect(credentials.resolveGitHubToken).not.toHaveBeenCalled();expect(globalThis.fetch).not.toHaveBeenCalled();
});
it('Node 原生测试上下文同样要求显式注入',async()=>{
 const oldVitest=process.env.VITEST,oldNode=process.env.NODE_ENV,oldContext=process.env.NODE_TEST_CONTEXT;
 delete process.env.VITEST;process.env.NODE_ENV='production';process.env.NODE_TEST_CONTEXT='child-v8';
 try {await expect(submitManagedPrUpdate({repo:'perfectuser21/cecelia',number:7,head:'a'.repeat(40)})).rejects.toThrow('MANAGED_PR_UPDATE_UNCONFIRMED');
  const credentials=await import('../../github-credentials.js');expect(credentials.resolveGitHubToken).not.toHaveBeenCalled();expect(globalThis.fetch).not.toHaveBeenCalled();
 }finally{if(oldVitest===undefined)delete process.env.VITEST;else process.env.VITEST=oldVitest;
  if(oldNode===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=oldNode;
  if(oldContext===undefined)delete process.env.NODE_TEST_CONTEXT;else process.env.NODE_TEST_CONTEXT=oldContext;}
});
it('全部续接 GitHub 读取未注入时在凭据和外网前失败',async()=>{
 const {readManagedPrResumeGithub}=await import('../managed-pr-resume-github.js');
 const identity={repo:'perfectuser21/cecelia',branch:'cp-test',base:'a'.repeat(40),scope:{}};
 await expect(readManagedPrResumeGithub(identity)).rejects.toBeTruthy();
 await expect(readManagedPrUpdateCommit({repo:identity.repo,head:identity.base})).rejects.toBeTruthy();
 await expect(isManagedPrUpdateAncestor({repo:identity.repo,ancestor:identity.base,head:identity.base})).rejects.toBeTruthy();
 const credentials=await import('../../github-credentials.js');expect(credentials.resolveGitHubToken).not.toHaveBeenCalled();expect(globalThis.fetch).not.toHaveBeenCalled();
});
it.each([403,422])('仅明确 HTTP %s 返回拒绝且不读取正文',async status=>{
 const fetchFn=vi.fn(async()=>({ok:false,status,json:async()=>{throw Error('body must not be read');}}));
 await expect(submitManagedPrUpdate({repo:'perfectuser21/cecelia',number:7,head:'a'.repeat(40)},{tokenFn:async()=>'fixture',fetchFn}))
  .resolves.toEqual({status:'rejected',http_status:status});
});
it('500 或断线不被误判为确定拒绝',async()=>{
 for(const fetchFn of [async()=>({ok:false,status:500}),async()=>{throw Error('offline');}])
  await expect(submitManagedPrUpdate({repo:'perfectuser21/cecelia',number:7,head:'a'.repeat(40)},{tokenFn:async()=>'fixture',fetchFn})).rejects.toBeTruthy();
});
it('成功响应正文不能伪造明确拒绝',async()=>{
 const fetchFn=vi.fn(async()=>({ok:true,status:202,json:async()=>({status:'rejected',http_status:403})}));
 await expect(submitManagedPrUpdate({repo:'perfectuser21/cecelia',number:7,head:'a'.repeat(40)},{tokenFn:async()=>'fixture',fetchFn})).resolves.toEqual({status:'submitted'});
});
it.each(['evil.example/repo','perfectuser21/cecelia@evil.example','perfectuser21/cecelia/../../evil','perfectuser21/other'])('拒绝越权仓库 %s 且不读取凭据',async repo=>{
 const tokenFn=vi.fn(async()=> 'fixture'),fetchFn=vi.fn(async()=>{throw Error('unexpected network');}),deps={tokenFn,fetchFn};
 const head='a'.repeat(40);
 await expect(submitManagedPrUpdate({repo,number:7,head},deps)).rejects.toThrow('MANAGED_PR_UPDATE_UNCONFIRMED');
 await expect(readManagedPrUpdateCommit({repo,head},deps)).rejects.toThrow('MANAGED_PR_UPDATE_UNCONFIRMED');
 await expect(isManagedPrUpdateAncestor({repo,ancestor:head,head},deps)).rejects.toThrow('MANAGED_PR_UPDATE_UNCONFIRMED');
 expect(tokenFn).not.toHaveBeenCalled();expect(fetchFn).not.toHaveBeenCalled();
});
it('拒绝非法 PR 或 SHA，禁止将 URL 控制字符带入请求',async()=>{
 const tokenFn=vi.fn(async()=> 'fixture'),fetchFn=vi.fn(async()=>{throw Error('unexpected network');}),deps={tokenFn,fetchFn};
 const repo='perfectuser21/cecelia',head='a'.repeat(40);
 await expect(submitManagedPrUpdate({repo,number:'7/../../evil',head},deps)).rejects.toBeTruthy();
 await expect(readManagedPrUpdateCommit({repo,head:`${head}?redirect=https://evil.example`},deps)).rejects.toBeTruthy();
 await expect(isManagedPrUpdateAncestor({repo,ancestor:'../evil',head},deps)).rejects.toBeTruthy();
 expect(tokenFn).not.toHaveBeenCalled();expect(fetchFn).not.toHaveBeenCalled();
});
