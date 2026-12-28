vi.mock('../../github-credentials.js',()=>({resolveGitHubToken:async()=>{throw Error('test credentials prohibited');}}));
beforeEach(()=>vi.stubGlobal('fetch',async()=>{throw Error('test network prohibited');}));
afterEach(()=>vi.unstubAllGlobals());
import { afterEach,beforeEach,describe,it,expect,vi } from 'vitest';
import { verifyManagedPrResumeGithub, readManagedPrResumeGithub } from '../managed-pr-resume-github.js';

const original='a'.repeat(40), main='b'.repeat(40), head='c'.repeat(40);
const input={repo:'owner/repo',branch:'cp-test',base:original,scope:{exact_paths:['test.js'],path_prefixes:[]}};
const pr={number:42,state:'open',draft:false,html_url:'https://github.com/owner/repo/pull/42',changed_files:1,
 head:{ref:input.branch,sha:head,repo:{full_name:input.repo}},base:{ref:'main',sha:main,repo:{full_name:input.repo}}};
function reader(change={}) { return async path => {
 let value;
 if(path.includes('/git/ref/')) value={object:{sha:head}};
 else if(path.includes('/branches/main')) value={commit:{sha:main}};
 else if(path.includes('/git/trees/')) value={truncated:false,tree:[{path:'test.js',type:'blob',mode:'100644',sha:head}]};
 else if(path.includes('/pulls?')) value=[pr];
 else if(path.includes('/pulls/42/files')) value=[{filename:'test.js',status:'modified'}];
 else if(path.endsWith('/pulls/42')) value=pr;
 else if(path.includes(`/compare/${original}...`)) value={base_commit:{sha:original},merge_base_commit:{sha:original},status:'ahead'};
 else if(path.includes(`/compare/${main}...${head}`)) value={base_commit:{sha:main},merge_base_commit:{sha:original},status:'diverged'};
 else throw Error(path);
 return {data:change[path]??value,next:false};
}; }
describe('已有 PR 远端证据',()=>{
 it('允许主线前进，按当前 PR 差异判定写域',async()=>{
  const result=await verifyManagedPrResumeGithub(input,reader());
  expect(result).toMatchObject({number:42,head,main,merge_base:original,files:[{path:'test.js',status:'modified'}]});
 });
 it('允许 PR 合入更新的主线',async()=>{
  const path=`repos/${input.repo}/compare/${main}...${head}`;
  await expect(verifyManagedPrResumeGithub(input,reader({[path]:{base_commit:{sha:main},merge_base_commit:{sha:main},status:'ahead'}}))).resolves.toMatchObject({merge_base:main});
 });
 it('拒绝候选、文件和祖先证据异常',async()=>{
  const pull=`repos/${input.repo}/pulls?state=all&head=owner:${input.branch}&per_page=100&page=1`;
  const files=`repos/${input.repo}/pulls/42/files?per_page=100&page=1`;
  for(const change of [{[pull]:[]},{[pull]:[pr,pr]},{[`repos/${input.repo}/pulls/42`]:{...pr,state:'closed'}},
   {[`repos/${input.repo}/pulls/42`]:{...pr,draft:true}},{[`repos/${input.repo}/pulls/42`]:{...pr,head:{...pr.head,repo:{full_name:'other/repo'}}}},
   {[files]:[{filename:'test.js',status:'renamed'}]},{[files]:[{filename:'test.js',status:'removed'}]},
   {[files]:[{filename:'outside.js',status:'added'}]},{[files]:[{filename:'../test.js',status:'added'}]},
   {[`repos/${input.repo}/git/trees/${head}`]:{truncated:false,tree:[{path:'test.js',type:'blob',mode:'120000',sha:head}]}},
   {[`repos/${input.repo}/compare/${original}...${head}`]:{base_commit:{sha:original},merge_base_commit:{sha:main},status:'diverged'}}])
   await expect(verifyManagedPrResumeGithub(input,reader(change))).rejects.toThrow('MANAGED_PR_RESUME_REMOTE_UNCONFIRMED');
 });
 it('拒绝分页不完整及前后漂移',async()=>{
  const base=reader(); let count=0;
  await expect(verifyManagedPrResumeGithub(input,async path=>path.includes('/files?')?{data:[],next:true}:base(path))).rejects.toThrow();
  await expect(verifyManagedPrResumeGithub(input,async path=>{const result=await base(path); if(path.includes('/git/ref/')&&++count===2)return {data:{object:{sha:main}},next:false};return result;})).rejects.toThrow();
 });
 it('逐页读取完整文件集并拒绝条数不符',async()=>{
  const paths=Array.from({length:101},(_,i)=>`test-${i}.js`), scope={exact_paths:paths,path_prefixes:[]};
  const fallback=reader(), detail=`repos/${input.repo}/pulls/42`;
  const paged=async path=>{
   if(path===detail)return {data:{...pr,changed_files:101},next:false};
   if(path.includes('/git/trees/'))return {data:{truncated:false,tree:paths.map(name=>({path:name,type:'blob',mode:'100644',sha:head}))},next:false};
   if(path.includes('/files?')) {const page=Number(new URL(`https://api.github.com/${path}`).searchParams.get('page'));return {data:(page===1?paths.slice(0,100):paths.slice(100)).map(filename=>({filename,status:'added'})),next:page===1};}
   return fallback(path);
  };
  await expect(verifyManagedPrResumeGithub({...input,scope},paged)).resolves.toMatchObject({files:expect.arrayContaining([{path:'test-100.js',status:'added'}])});
  await expect(verifyManagedPrResumeGithub({...input,scope},async path=>path===detail?{data:{...pr,changed_files:102},next:false}:paged(path))).rejects.toThrow();
 });
 it.each([100,200])('接受 %i 条且末页恰好满页、无下一页链接',async count=>{
  const paths=Array.from({length:count},(_,i)=>`test-${i}.js`), scope={exact_paths:paths,path_prefixes:[]};
  const fallback=reader(), detail=`repos/${input.repo}/pulls/42`;
  const paged=async path=>{
   if(path===detail)return {data:{...pr,changed_files:count},next:false};
   if(path.includes('/git/trees/'))return {data:{truncated:false,tree:paths.map(name=>({path:name,type:'blob',mode:'100644',sha:head}))},next:false};
   if(path.includes('/files?')) {const page=Number(new URL(`https://api.github.com/${path}`).searchParams.get('page'));return {data:paths.slice((page-1)*100,page*100).map(filename=>({filename,status:'modified'})),next:page*100<count};}
   return fallback(path);
  };
  expect((await verifyManagedPrResumeGithub({...input,scope},paged)).files).toHaveLength(count);
 });
 it('网络封装拒绝不安全分页链接',async()=>{
  const response={ok:true,headers:{get:()=>'<https://evil.example/>; rel="next"'},json:async()=>[]};
  await expect(readManagedPrResumeGithub(input,{tokenFn:async()=> 'fixture',fetchFn:async()=>response})).rejects.toThrow();
 });
});
describe('真实远端读取入口的 PR base SHA',()=>{
 const stale='d'.repeat(40), compare=`repos/${input.repo}/compare/${stale}...${main}`;
 function transport({baseSha=main,comparison,mutate}={}) {
  const fallback=reader(),seen=[];let details=0;
  const fetchFn=async url=>{const target=new URL(url),path=target.pathname.slice(1)+target.search;seen.push(path);let result;
   if(path===`repos/${input.repo}/pulls/42`){details++;const value=mutate?mutate(details):baseSha;result={data:{...pr,base:{...pr.base,sha:value}},next:false};}
   else if(path===compare)result={data:comparison??{base_commit:{sha:stale},merge_base_commit:{sha:stale},status:'ahead'},next:false};
   else result=await fallback(path);
   return {ok:true,headers:{get:()=>null},json:async()=>result.data};};
  return {seen,read:(options={})=>readManagedPrResumeGithub(input,{tokenFn:async()=> 'fixture',fetchFn,...options})};
 }
 it('base 相等或为当前 main 祖先时通过并继续比较当前 main',async()=>{
  const same=transport(),older=transport({baseSha:stale});
  expect(await same.read()).toMatchObject({head,main,merge_base:original});
  const result=await older.read();expect(result).toMatchObject({head,main,merge_base:original});
  expect(result).not.toHaveProperty('pr_base_sha');
  expect((await transport({baseSha:stale}).read({includePrBase:true})).pr_base_sha).toBe(stale);
  expect(older.seen.filter(x=>x===compare)).toHaveLength(2);
  expect(older.seen.filter(x=>x===`repos/${input.repo}/compare/${main}...${head}`)).toHaveLength(2);
 });
 it.each([
  ['非祖先',{base_commit:{sha:stale},merge_base_commit:{sha:original},status:'diverged'}],
  ['main 回退',{base_commit:{sha:stale},merge_base_commit:{sha:main},status:'behind'}],
  ['伪造 base',{base_commit:{sha:original},merge_base_commit:{sha:stale},status:'ahead'}],
  ['伪造 merge base',{base_commit:{sha:stale},merge_base_commit:{sha:head},status:'ahead'}],
  ['缺失比较结果',{}],
  ['矛盾的 identical 状态',{base_commit:{sha:stale},merge_base_commit:{sha:stale},status:'identical'}],
 ])('%s 证据拒绝',async(_name,comparison)=>{
  await expect(transport({baseSha:stale,comparison}).read()).rejects.toThrow('MANAGED_PR_RESUME_REMOTE_UNCONFIRMED');
 });
 it('两次均可证明祖先时，当前 main 波动仍拒绝',async()=>{
  const later='e'.repeat(40),fallback=reader();let reads=0;
  const fetchFn=async url=>{const u=new URL(url),path=u.pathname.slice(1)+u.search;let result;
   if(path===`repos/${input.repo}/branches/main`)result={data:{commit:{sha:++reads===1?main:later}},next:false};
   else if(path===`repos/${input.repo}/pulls/42`)result={data:{...pr,base:{...pr.base,sha:stale}},next:false};
   else if(path===`repos/${input.repo}/compare/${stale}...${main}`||path===`repos/${input.repo}/compare/${stale}...${later}`)
    result={data:{base_commit:{sha:stale},merge_base_commit:{sha:stale},status:'ahead'},next:false};
   else if(path===`repos/${input.repo}/compare/${later}...${head}`)
    result={data:{base_commit:{sha:later},merge_base_commit:{sha:original},status:'diverged'},next:false};
   else result=await fallback(path);
   return {ok:true,headers:{get:()=>null},json:async()=>result.data};};
  await expect(readManagedPrResumeGithub(input,{tokenFn:async()=> 'fixture',fetchFn})).rejects.toThrow('MANAGED_PR_RESUME_REMOTE_UNCONFIRMED');
 });
 it('拒绝非法或缺失 SHA 及双快照间 base 波动',async()=>{
  for(const baseSha of ['not-a-sha',null,'',[stale]])await expect(transport({baseSha}).read()).rejects.toThrow('MANAGED_PR_RESUME_REMOTE_UNCONFIRMED');
  await expect(transport({mutate:n=>n===1?main:stale}).read()).rejects.toThrow('MANAGED_PR_RESUME_REMOTE_UNCONFIRMED');
 });
});
